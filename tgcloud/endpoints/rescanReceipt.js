// endpoints/rescanReceipt.js — re-run extraction for an existing receipt.
//
// Useful when an extraction was produced by an older pipeline, or when the
// vision model misread the photo: the stored image is re-read and the items are
// replaced, without asking the user to upload the photograph again.

import { EndpointError } from 'sdk';
import { requireParticipantByTgId } from '../lib/security/auth.js';
import { processReceiptImage } from '../lib/receipts/process.js';
import { loadReceiptView } from '../lib/store/receipts.js';

export default async function (input, ctx) {
  const user = ctx.initData && ctx.initData.user;
  if (!user) throw new EndpointError('Unauthorized.', { code: 'UNAUTHORIZED' });
  await requireParticipantByTgId(user.id);

  const receiptId = Number(input && input.receiptId);
  if (!Number.isFinite(receiptId) || receiptId <= 0) {
    throw new EndpointError('A valid receiptId is required.', { code: 'BAD_INPUT' });
  }

  const result = await processReceiptImage(receiptId);
  if (result.kind !== 'ok') {
    throw new EndpointError(result.error || 'Could not re-read this receipt.', { code: 'RESCAN_FAILED' });
  }

  return loadReceiptView(receiptId);
}
