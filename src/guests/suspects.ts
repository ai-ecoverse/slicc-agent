import { folded } from './names.ts';

export type Suspect = 'name' | 'key' | 'vault';

const NAMED = [
  /^\.env(?!(?:rc|\.[^.]+)?\.(?:example|sample|template|dist)$)/,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn)$/,
  /^id_[^.]*$|^id_(?:rsa|dsa|ecdsa|ed25519)\S*(?<!\.pub)$/,
  /^[._]netrc$|^\.(?:npmrc|pypirc|pgpass|htpasswd|dockercfg|git-credentials|vault-token|boto|s3cfg)$/,
  /^\.?credentials?\b(?!.*\.(?:[cm]?[jt]sx?|cs|swift|py|go|rs|rb|java|kt|php|c|cc|cpp|h|hpp|md|html|css|vue|svelte)$)/,
  /\.tfstate(?:\.|$)|\.tfvars(?:\.json)?$/,
];

const KEYS = new RegExp(
  [
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    /\bABSK[A-Za-z0-9+/]{40,}/,
    /\bgh[pousr]_[A-Za-z0-9]{36,}/,
    /\bgithub_pat_\w{40,}/,
    /\bglpat-[\w-]{20,}/,
    /\bxox[abeprs]-[\w-]{10,}/,
    /\bsk-(?=[A-Za-z_-]*\d)[\w-]{20,}/,
    /\b[rs]k_live_[0-9A-Za-z]{16,}/,
    /\bnpm_[A-Za-z0-9]{36}\b/,
    /\bhf_[A-Za-z]{30,}\b/,
    /\bAIza[\w-]{35}/,
    /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/,
  ]
    .map(({ source }) => source)
    .join('|')
);

const VAULTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.azure',
  '.kube',
  '.docker',
  '.gcloud',
  'gcloud',
  '.password-store',
]);

const decoder = new TextDecoder('latin1');

export const namedSecret = (name: string): boolean => {
  const plain = folded(name);
  return NAMED.some((one) => one.test(plain));
};

export const holdsCredentials = (name: string): boolean => VAULTS.has(folded(name));

export function keyIn(bytes: Uint8Array): boolean {
  const text = decoder.decode(bytes);
  return KEYS.test(text) || (text.includes('\0') && KEYS.test(text.replaceAll('\0', '')));
}
