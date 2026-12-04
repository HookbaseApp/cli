export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Object keys from our own API responses (camelCase/snake_case) are always
// valid tag names, but this guards against anything unexpected — an element
// name can't start with a digit or contain most punctuation.
function sanitizeTagName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'item';
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

/**
 * Text content safe to print: characters XML 1.0 can't hold even escaped (C0 controls other than
 * tab/LF/CR, lone surrogates, U+FFFE/U+FFFF) become U+FFFD, and DEL, C1 controls and bidi
 * overrides become character references, so untrusted values (a receiver's response in the shadow
 * log) can't drive the terminal when --xml output is printed.
 */
const XML_INVALID = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const XML_TERMINAL_UNSAFE = /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function xmlTextContent(value: string): string {
  return escapeXml(value.replace(XML_INVALID, '\ufffd'))
    .replace(XML_TERMINAL_UNSAFE, (c) => `&#x${c.charCodeAt(0).toString(16)};`);
}

function valueToXml(value: unknown, tagName: string, indent: string): string {
  if (value === null || value === undefined) {
    return `${indent}<${tagName} />\n`;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${indent}<${tagName} />\n`;
    }
    return (
      `${indent}<${tagName}>\n` +
      value.map((item) => valueToXml(item, 'item', `${indent}  `)).join('') +
      `${indent}</${tagName}>\n`
    );
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      return `${indent}<${tagName} />\n`;
    }
    return (
      `${indent}<${tagName}>\n` +
      entries.map(([key, val]) => valueToXml(val, sanitizeTagName(key), `${indent}  `)).join('') +
      `${indent}</${tagName}>\n`
    );
  }

  return `${indent}<${tagName}>${xmlTextContent(String(value))}</${tagName}>\n`;
}

/** Generic JSON-shaped-data-to-XML serializer, used by every command's `--xml` output. */
export function toXml(data: unknown, rootName = 'response'): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${valueToXml(data, sanitizeTagName(rootName), '')}`;
}
