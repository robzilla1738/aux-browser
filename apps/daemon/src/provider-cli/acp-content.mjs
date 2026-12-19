/* See THIRD_PARTY.md for applicable source credits. */
const bounded = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
const metadata = (value, limit) => bounded(value, limit).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();

function reference(value) {
  const uri = metadata(value, 2048);
  if (!uri) return '';
  try {
    const parsed = new URL(uri);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'file:') && !parsed.username && !parsed.password) return uri;
  } catch {
    // A native resource identifier may have no URL representation in Aux.
  }
  return '';
}

export function acpContentText(block) {
  switch (block?.type) {
    case 'text': return typeof block.text === 'string' ? block.text : '';
    case 'resource_link': {
      const label = metadata(block.title, 512) || metadata(block.name, 512) || 'Resource';
      const description = metadata(block.description, 2048);
      return [description ? `${label}: ${description}` : label, reference(block.uri)].filter(Boolean).join('\n');
    }
    case 'resource':
      if (typeof block.resource?.text === 'string') return block.resource.text;
      return attachment('Binary resource', block.resource);
    case 'image': return attachment('Image', block);
    case 'audio': return attachment('Audio', block);
    default: return '';
  }
}

function attachment(label, block) {
  const mime = metadata(block?.mimeType, 256), uri = reference(block?.uri);
  return [`[${label}${mime ? ` (${mime})` : ''}]`, uri].filter(Boolean).join('\n');
}

export function acpMessageText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks.map(acpContentText).filter(Boolean).join('\n');
}
