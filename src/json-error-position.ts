/**
 * Where a text stops being JSON, as "line 3, column 5". The platform's own message can quote the
 * text around the error, which may hold keys, and often gives no position.
 */
export function jsonErrorPosition(text: string): string {
  let at = 0;
  const eat = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    if (!pattern.test(text)) return false;
    at = pattern.lastIndex;
    return true;
  };
  const next = (pattern: RegExp): boolean => {
    eat(/[ \t\r\n]*/y);
    return eat(pattern);
  };
  const string = /"(?:[^"\\\p{Cc}]|[\x7f-\x9f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"/uy;
  const scalar = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
  const list = (item: () => boolean, close: RegExp): boolean => {
    if (next(close)) return true;
    do if (!item()) return false;
    while (next(/,/y));
    return next(close);
  };
  const value = (): boolean => {
    if (next(/\{/y)) return list(() => next(string) && next(/:/y) && value(), /\}/y);
    if (next(/\[/y)) return list(value, /\]/y);
    return next(string) || next(scalar);
  };
  value();
  eat(/[ \t\r\n]*/y);
  const before = text.slice(0, at).split("\n");
  return `line ${before.length}, column ${before.at(-1)!.length + 1}`;
}
