/** Server-side — load latest jobsheet PDF from job_media for email attach. */

/**
 * @param {string} imageUrl
 * @param {import('@supabase/supabase-js').SupabaseClient} adminClient
 * @returns {Promise<Buffer|null>}
 */
async function fetchPdfBytesFromStorageUrl(imageUrl, adminClient) {
  if (!imageUrl) return null;

  const storageMatch = String(imageUrl).match(/\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/);
  if (storageMatch && adminClient) {
    const [, bucket, path] = storageMatch;
    const { data, error } = await adminClient.storage.from(bucket).download(path);
    if (!error && data) {
      const arrayBuffer = await data.arrayBuffer();
      return Buffer.from(arrayBuffer);
    }
  }

  try {
    const response = await fetch(imageUrl);
    if (!response.ok) return null;
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch (e) {
    console.warn('[loadJobsheetPdfAttachment] fetch failed', e?.message || e);
    return null;
  }
}

/**
 * Load the newest job_media PDF for a job as a Nodemailer attachment.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {string} jobId
 * @param {string} [jobNumber]
 * @returns {Promise<{ attachment: { filename: string, content: Buffer, contentType: string } | null, skippedReason?: string }>}
 */
export async function loadJobsheetPdfAttachment(supabase, jobId, jobNumber = '') {
  if (!jobId) {
    return { attachment: null, skippedReason: 'missing_job_id' };
  }

  let rows = null;
  let error = null;
  ({ data: rows, error } = await supabase
    .from('job_media')
    .select('id, image_url, filename, created_at')
    .eq('job_id', jobId)
    .eq('media_type', 'pdf')
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(1));

  // Older DBs may lack filename on job_media
  if (error && (error.code === 'PGRST204' || String(error.message || '').includes('filename'))) {
    ({ data: rows, error } = await supabase
      .from('job_media')
      .select('id, image_url, created_at')
      .eq('job_id', jobId)
      .eq('media_type', 'pdf')
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(1));
  }

  if (error) {
    console.warn('[loadJobsheetPdfAttachment] job_media query', error.message);
    return { attachment: null, skippedReason: 'pdf_query_failed' };
  }

  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row?.image_url) {
    return { attachment: null, skippedReason: 'pdf_not_found' };
  }

  const buffer = await fetchPdfBytesFromStorageUrl(row.image_url, supabase);
  if (!buffer || !buffer.length) {
    return { attachment: null, skippedReason: 'pdf_fetch_failed' };
  }

  const safeJobNo = String(jobNumber || jobId)
    .trim()
    .replace(/[^\w.-]+/g, '_');
  const fromRow =
    row.filename && String(row.filename).toLowerCase().endsWith('.pdf')
      ? String(row.filename).trim()
      : null;
  const filename = fromRow || `jobsheet-${safeJobNo || 'job'}.pdf`;

  return {
    attachment: {
      filename,
      content: buffer,
      contentType: 'application/pdf',
    },
  };
}
