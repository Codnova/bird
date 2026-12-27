// Offline developer tool. Decode the structural record only, ignoring any
// original posts or other fields that may be present in piped JSON.
import { captureTimelinePage } from '../dist/lib/capture-page.js';
import { decodeCaptureStructure } from '../dist/lib/capture-structure.js';

try {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) {
      throw new Error('Input too large');
    }
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const sample = input?.sample ?? input;
  const structure = decodeCaptureStructure(sample?.pageDiagnostic?.structure ?? sample);
  const { timeline, errors, requestCursor, root } = structure;
  delete process.env.BIRD_CAPTURE_SHAPES;
  const page = captureTimelinePage(
    root?.instructions,
    requestCursor,
    { quoteDepth: 0 },
    timeline === 'list' ? undefined : timeline,
    errors,
  );
  console.log(JSON.stringify({
    structure,
    replay: { outcome: page.pageOutcome, diagnostic: page.pageDiagnostic, posts: page.tweets?.length ?? 0 },
  }, null, 2));
} catch {
  console.error('Expected a version 1 Bird capture structure or diagnostic envelope on stdin (maximum 2 MiB).');
  process.exitCode = 1;
}
