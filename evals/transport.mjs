import { STRICT_HEADER, strictSeen } from '../src/secrets/strict.ts';

export const checkedClassify = (classify) => (model, context, options) => {
  const { [STRICT_HEADER]: nonce, ...headers } = options?.headers ?? {};
  if (nonce) strictSeen(nonce, 'checked');
  return classify(model, context, { ...options, headers });
};
