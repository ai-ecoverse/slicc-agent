import { folded } from './names.ts';

export type Suspect = 'name' | 'key' | 'vault';

const NAMED = [
  /^\.env(?!(?:rc|\.[^.]+)?\.(?:example|sample|template|dist)$)/,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn)$/,
  /^id_[^.]*$|^id_(?:rsa|dsa|ecdsa|ed25519)\S*(?<!\.pub)$/,
  /^[._]netrc$|^\.(?:npmrc|pypirc|pgpass|htpasswd|dockercfg|git-credentials|vault-token|boto|s3cfg)$/,
  /^\.?credentials?\b(?!.*\.(?:[cm]?[jt]sx?|cs|swift|py|go|rs|rb|java|kt|php|c|cc|cpp|h|hpp|md|html|css|vue|svelte)$)/,
  /\.tfstate(?:\.|$)|\.tfvars(?:\.json)?$/,
  /^(?:access_tokens\.db|application_default_credentials\.json|adc\.json)$/,
];

const KEYS = new RegExp(
  [
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    /\bABSK[A-Za-z0-9+/]{40,}/,
    /\bgh[pousr]_[A-Za-z0-9]{36,}/,
    /\bgithub_pat_\w{40,}/,
    /\bglpat-[\w-]{20,}/,
    /\b(?:xox[abeprs]|xapp)-[\w-]{10,}/,
    /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/[\w/]{20,}/,
    /\bsk-(?=[A-Za-z_-]{0,100}\d)[\w-]{20,}/,
    /\b[rs]k_live_[0-9A-Za-z]{16,}/,
    /\bnpm_[A-Za-z0-9]{36}\b/,
    /\bhf_[A-Za-z]{30,}\b/,
    /\bAIza[\w-]{35}/,
    /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/,
  ]
    .map(({ source }) => source)
    .join('|')
);

const PLACEHOLDER = [
  'pass(?:word|wd|phrase)?',
  'pwd?',
  'secret',
  'token',
  'change-?me',
  'example',
  'test',
  'user(?:name)?',
  'postgres',
  'root',
  'admin',
  'guest',
  'foo',
  'bar',
  '(?:my|your|the|some)[\\w-]*',
  'x+',
  '[*.]+',
].join('|');

const ADDRESS = new RegExp(
  `\\b[a-z][a-z0-9+.-]{0,20}://[^\\s:@/'"\`]*:(?!(?:${PLACEHOLDER})@)(?![$<{%[])[^\\s@/'"\`]+@[^\\s@/'"\`]`,
  'i'
);

const FOLDERS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.azure',
  '.kube',
  '.docker',
  '.gcloud',
  '.password-store',
]);

const GCLOUD = 'gcloud';

const decoder = new TextDecoder('latin1');

export const namedSecret = (name: string): boolean => {
  const plain = folded(name);
  return NAMED.some((one) => one.test(plain));
};

export function credentialsIn(folder: string): string | undefined {
  const names = folder.split('/');
  const at = names
    .map(folded)
    .findIndex(
      (name, i, all) => FOLDERS.has(name) || (name === GCLOUD && all[i - 1] === '.config')
    );
  return at < 0 ? undefined : names.slice(0, at + 1).join('/');
}

export const isCredentials = (path: string): boolean =>
  credentialsIn(path) !== undefined || folded(path).endsWith(`/${GCLOUD}`);

export function keyIn(bytes: Uint8Array): boolean {
  const text = decoder.decode(bytes);
  const all = text.includes('\0') ? [text, text.replaceAll('\0', '')] : [text];
  return all.some((one) => KEYS.test(one) || ADDRESS.test(one));
}
