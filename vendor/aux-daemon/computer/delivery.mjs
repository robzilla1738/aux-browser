// A read travels through the tool wrapper into the shared result budget. Only the metadata belongs
// in the transcript. The callback is process-local and released as soon as the answer is fitted.
const acknowledge = Symbol.for('aux.computer.acknowledgeRead');

export function pendingRead(metadata, accept) {
  Object.defineProperty(metadata, acknowledge, {value: accept, configurable: true});
  return metadata;
}

export function fitReads(reads, partial) {
  if (!Array.isArray(reads)) return;
  for (const read of reads) {
    if (!read?.[acknowledge]) continue;
    if (partial) read.coverage = 'partial';
    else read[acknowledge]();
    delete read[acknowledge];
  }
}
