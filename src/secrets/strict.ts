export const STRICT_HEADER = 'x-slicc-strict';
export const STRICT_ASKED = '1';
export const STRICT_CHECKED = 'checked';
export const STRICT_REFUSED = 'refused';

type Seen = { status: number; headers: Record<string, string> };

export function strictCall(checked = true) {
  const marks: (string | undefined)[] = [];
  const headers: Record<string, string> = checked ? { [STRICT_HEADER]: STRICT_ASKED } : {};
  return {
    headers,
    onResponse: (response: Seen): void => {
      const found = Object.entries(response.headers ?? {}).find(
        ([name]) => name.toLowerCase() === STRICT_HEADER
      );
      marks.push(found?.[1]);
    },
    failed: (): boolean =>
      marks.some((mark) => mark === STRICT_REFUSED || (checked && mark !== STRICT_CHECKED)),
  };
}
