export const MAX_RANGE_STALE_LINES = 100;
export const MAX_HASH_SOURCE_BYTES = 500;
export const NEW_CONTENT_NOT_ARRAY_MSG =
  `[E_BAD_SHAPE] "text" must be an array of strings, one per line (use [] to delete).`;
export const NEW_CONTENT_NOT_STRING_MSG =
  `[E_BAD_SHAPE] "text" must be a string holding the exact text to write. Use "" to delete the range and a lone newline for one blank line; line breaks inside the string separate lines.`;
export const NUL_CONTENT_MSG =
  `[E_BAD_SHAPE] Content contains a NUL byte (U+0000); a text file cannot contain NUL, and writing it would break further reads and edits. Remove the NUL byte and retry.`;
