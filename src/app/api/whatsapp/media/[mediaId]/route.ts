import { NextResponse } from 'next/server'
import { getSessionUser, resolveProfileAccountId } from '@/lib/auth/session-user'
import { getMediaUrl, openMediaStream, MetaApiError } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import { mediaProxyHeaders } from '@/lib/media/proxy-response-headers'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { findMediaJob } from '@/lib/media-jobs/queue'
import { mediaStorageFromEnv } from '@/lib/media-jobs/r2-storage'
import { logEvent } from '@/lib/observability/log'
import { mediaJobsEnabled } from '@/lib/reliability/flags'
import { isMetaMediaId } from '@/lib/whatsapp/meta-media-url'

const t = getT('Api')

export async function GET(
  request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const { mediaId } = await params

    if (!mediaId || !isMetaMediaId(mediaId)) {
      return NextResponse.json(
        { error: t('media.idRequired') },
        { status: 400 }
      )
    }

    const session = await getSessionUser()
    if (!session.ok) return session.response
    const { supabase, user } = session

    const limit = checkRateLimit(`whatsapp-media:${user.id}`, RATE_LIMITS.whatsappMedia)
    if (!limit.success) return rateLimitResponse(limit)

    // whatsapp_config is per account, not per user.
    const accountId = await resolveProfileAccountId(supabase, user.id)
    if (!accountId) {
      return NextResponse.json(
        { error: t('common.profileNotLinked') },
        { status: 403 },
      )
    }

    // Our own copy first: it needs no Meta call and outlives Meta's retention.
    if (mediaJobsEnabled()) {
      const stored = await serveFromStorage(
        accountId,
        mediaId,
        request.headers.get('range')
      )
      if (stored) return stored
    }

    // Fetch and decrypt WhatsApp config
    const { data: config, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .single()

    if (configError || !config) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfigured') },
        { status: 400 }
      )
    }

    const accessToken = decrypt(config.access_token)

    // Get the download URL from Meta
    const mediaInfo = await getMediaUrl({ mediaId, accessToken })

    const { stream, contentType, contentLength } = await openMediaStream({
      downloadUrl: mediaInfo.url,
      accessToken,
    })

    const headers = new Headers(mediaProxyHeaders(mediaId, contentType || mediaInfo.mimeType))
    if (contentLength !== null) headers.set('Content-Length', String(contentLength))

    return new Response(stream, { status: 200, headers })
  } catch (error) {
    // Meta deletes inbound media ~30 days after receipt, so a pointer
    // stored before the inbound mirror shipped (issue #466) eventually
    // resolves to nothing. That is expected end-of-life, not a server
    // fault: 410 tells the bubble to render "unavailable", and a single
    // warn line keeps a decade-old thread from filling the logs with
    // stack traces every time an agent scrolls past it.
    if (error instanceof MetaApiError && error.isMissingObject) {
      const { mediaId } = await params
      console.warn(
        `[whatsapp/media] ${mediaId} is no longer available from Meta ` +
          `(code ${error.code ?? '?'}/${error.subcode ?? '?'})`
      )
      return NextResponse.json(
        {
          error: 'This attachment is no longer available.',
          code: 'media_expired',
        },
        { status: 410 }
      )
    }
    // Pass Meta's throttling through so the caller can back off, rather
    // than reporting it as a server fault.
    if (error instanceof MetaApiError && error.isRateLimited) {
      console.warn(`[whatsapp/media] rate limited by Meta (code ${error.code ?? '?'})`)
      return NextResponse.json(
        { error: t('media.fetchFailed'), code: 'media_rate_limited' },
        {
          status: 429,
          headers: { 'Retry-After': String(error.retryAfterSeconds ?? 30) },
        },
      )
    }
    console.error('Error in WhatsApp media GET:', error)
    return NextResponse.json(
      { error: t('media.fetchFailed') },
      { status: 500 }
    )
  }
}

/**
 * The response for a media job that has reached a final state, or null to fall
 * through to Meta. Any failure here falls through too, because Meta may well
 * still have the file.
 */
async function serveFromStorage(
  accountId: string,
  mediaId: string,
  range: string | null
): Promise<Response | null> {
  try {
    const job = await findMediaJob(supabaseAdmin(), accountId, mediaId)
    if (job?.status === 'unavailable') {
      return NextResponse.json(
        { error: 'This attachment is no longer available.', code: 'media_expired' },
        { status: 410 }
      )
    }
    if (job?.status !== 'stored' || !job.storage_key) return null
    const object = await mediaStorageFromEnv()?.get(job.storage_key, { range })
    if (!object) return null
    return new Response(object.body, {
      status: object.status,
      headers: {
        ...mediaProxyHeaders(
          mediaId,
          job.content_type ?? object.contentType ?? 'application/octet-stream'
        ),
        // Safari won't play video without these, and seeking depends on them.
        'Accept-Ranges': 'bytes',
        ...(object.contentLength ? { 'Content-Length': object.contentLength } : {}),
        ...(object.contentRange ? { 'Content-Range': object.contentRange } : {}),
      },
    })
  } catch (error) {
    logEvent('warn', 'media.storage_read_failed', { media_id: mediaId, error })
    return null
  }
}
