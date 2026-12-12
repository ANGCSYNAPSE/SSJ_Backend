/**
 * What a file really is, from its first bytes. The type a browser sends with an upload is only a claim: anyone can call a
 * web page "image/png". A file is kept under the type found here, and refused when it is none of these.
 */
const starts = (b, bytes, at = 0) => b.length >= at + bytes.length && bytes.every((x, i) => b[at + i] === x);
const text = (b, from, to) => b.subarray(from, to).toString("latin1");

const DOC = "application/msword";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** @returns {string | null} the type found, or null when the file is not one this site accepts */
export function realTypeOf(buffer, claimed = "") {
  const b = buffer;
  if (!b || b.length < 12) return null;
  if (starts(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (/^GIF8[79]a/.test(text(b, 0, 6))) return "image/gif";
  if (text(b, 0, 4) === "RIFF") {
    if (text(b, 8, 12) === "WEBP") return "image/webp";
    if (text(b, 8, 12) === "WAVE") return "audio/wav";
    return null;
  }
  if (text(b, 0, 5) === "%PDF-") return "application/pdf";
  if (text(b, 4, 8) === "ftyp") {
    // MP4 holds sound or film; the rest of the family (HEIC photos, QuickTime) is not accepted
    const brand = text(b, 8, 12);
    if (/^(heic|heix|hevc|mif1|msf1|avif|avis|qt  )$/.test(brand)) return null;
    return claimed === "audio/mp4" || /^M4[AB] $/.test(brand) ? "audio/mp4" : "video/mp4";
  }
  if (starts(b, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (text(b, 0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe6) === 0xe2)) return "audio/mpeg";
  // Word: the old format, and the new one (a zip with a word/ folder in it)
  if (starts(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return claimed === DOC ? DOC : null;
  if (starts(b, [0x50, 0x4b, 0x03, 0x04]) && b.includes("word/document.xml") && !b.includes("vbaProject.bin")) return DOCX;
  return null;
}
