const bytesToBase64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = bytesToBase64Url(random(32));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: bytesToBase64Url(new Uint8Array(digest)) };
}

export function randomState(): string {
  return [...random(32)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
