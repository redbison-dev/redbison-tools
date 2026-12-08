import React, { useEffect, useRef, useState } from 'react';
import { Lock, Unlock, ArrowDown, Loader2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import { useToolAnalytics } from '@/hooks/useToolAnalytics';
import { useToolResult } from '@/hooks/useToolResult';
import {
  AesError, decryptDetailed, DEFAULT_PBKDF2_ITERATIONS, encryptText, generateKey, IV_BYTES, OPENSSL_DEFAULT_ITERATIONS,
  type AesMode, type DecryptDetail, type EncryptResult, type KeyEncoding, type KeySource, type OutputFormat,
} from '@/lib/tools/w500/security-aes';
import { bytesToBase64, bytesToHex } from '@/lib/tools/w500/security-encoding';
import { SecurityShell, Panel, Pills, Field, OutputBlock, Notice, inputClass } from './securityShared';
import { useT } from '@/i18n';

type Direction = 'encrypt' | 'decrypt';

const SAMPLE_PASSWORD = 'correct horse battery staple';
const SAMPLE_TEXT = 'Meet at the north gate at 6. Bring the blue folder.';

/**
 * The sample values are there so the page shows a result on arrival, but the
 * first thing a visitor does is replace them. PostHog recorded rage clicks on
 * exactly these two fields (nine visitors in a week): triple-clicking to
 * select the sample. Selecting it on focus makes the first keystroke or paste
 * replace it; once the value is the visitor's own, focus behaves normally.
 */
const selectSample = (sample: string) => (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
  if (e.currentTarget.value === sample) e.currentTarget.select();
};

const AesEncryption = () => {
  const { t } = useT();
  const { trackAction } = useToolAnalytics();
  const [direction, setDirection] = useState<Direction>('encrypt');
  const [source, setSource] = useState<KeySource>('password');
  const [mode, setMode] = useState<AesMode>('GCM');
  const [password, setPassword] = useState(SAMPLE_PASSWORD);
  const [iterations, setIterations] = useState(String(DEFAULT_PBKDF2_ITERATIONS));
  const [key, setKey] = useState(() => bytesToHex(generateKey(256)));
  const [keyEncoding, setKeyEncoding] = useState<KeyEncoding>('hex');
  const [ivText, setIvText] = useState('');
  const [format, setFormat] = useState<OutputFormat>('compact');
  const [plaintext, setPlaintext] = useState(SAMPLE_TEXT);
  const [cipherInput, setCipherInput] = useState('');
  const [enc, setEnc] = useState<EncryptResult | null>(null);
  const [dec, setDec] = useState<DecryptDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useRef(0);
  const lastFailure = useRef('');

  const iter = Math.floor(Number(iterations));
  // ECB takes a key, not a password, so it only applies to the raw source.
  const effMode: AesMode = source === 'openssl' ? 'CBC' : mode === 'ECB' && source !== 'raw' ? 'GCM' : mode;

  // Counts once the visitor has touched the tool and the output has settled; the sample result on arrival is the baseline.
  useToolResult('converted', direction === 'encrypt' ? enc?.output ?? '' : dec?.text ?? '');

  const changeSource = (s: KeySource) => {
    setSource(s);
    if (s === 'openssl') setIterations(String(OPENSSL_DEFAULT_ITERATIONS));
    else if (s === 'password' && source === 'openssl') setIterations(String(DEFAULT_PBKDF2_ITERATIONS));
  };

  useEffect(() => {
    const id = ++run.current;
    const opts = { mode: effMode, source, password, key, keyEncoding, iterations: iter, ivText };
    if (source !== 'raw' && (!Number.isInteger(iter) || iter < 1)) { setError(t('Iterations must be a positive whole number.')); return; }
    if (direction === 'decrypt' && !cipherInput.trim()) { setDec(null); setError(null); return; }
    const timer = setTimeout(() => {
      setBusy(true);
      const job = direction === 'encrypt'
        ? encryptText(plaintext, { ...opts, format }).then((r) => { if (id === run.current) { setEnc(r); setError(null); } })
        : decryptDetailed(cipherInput, opts).then((r) => {
          if (id !== run.current) return;
          setDec(r); setError(null); lastFailure.current = '';
          trackAction('aes_decrypted', { mode: effMode, source, input_encoding: r.inputEncoding, kdf: r.kdf ?? 'none', iv_from: r.ivFrom ?? 'none' });
        });
      job.catch((e: Error) => {
        if (id !== run.current) return;
        setError(e.message);
        if (direction === 'decrypt') {
          // Only the fixed reason word leaves the page, never the message or anything typed.
          // Once per distinct failure: this runs again on every keystroke.
          const reason = e instanceof AesError ? e.code : 'other';
          const signature = `${reason}:${effMode}:${source}`;
          if (lastFailure.current !== signature) {
            lastFailure.current = signature;
            trackAction('aes_decrypt_failed', { mode: effMode, source, reason });
          }
        }
        if (direction === 'encrypt') setEnc(null); else setDec(null);
      }).finally(() => { if (id === run.current) setBusy(false); });
    }, 350);
    return () => clearTimeout(timer);
    // trackAction is stable enough; leaving it out avoids re-running encryption.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direction, source, effMode, password, key, keyEncoding, iter, format, plaintext, cipherInput, ivText]);

  const newKey = (bits: 128 | 256) => {
    const k = generateKey(bits);
    // Random bytes have no text form, so a generated key is shown in hex.
    if (keyEncoding === 'utf8') setKeyEncoding('hex');
    setKey(keyEncoding === 'base64' ? bytesToBase64(k) : bytesToHex(k));
    trackAction('aes_key_generated', { bits });
  };

  const sendToDecrypt = () => {
    if (!enc) return;
    setCipherInput(enc.output);
    setDirection('decrypt');
    trackAction('aes_round_trip');
  };

  const opensslCmd = source === 'openssl'
    ? direction === 'encrypt'
      ? `printf '%s' 'your text' | openssl enc -aes-256-cbc -pbkdf2 -iter ${iter} -a -A`
      : `echo 'U2FsdGVkX1...' | openssl enc -d -aes-256-cbc -pbkdf2 -iter ${iter} -a -A`
    : null;

  return (
    <SecurityShell h1={t('AES Encryption and Decryption Online')} toolName="AES Encrypt & Decrypt" icon={Lock}
      subtitle={t('Encrypt or decrypt text with AES-256-GCM or AES-CBC using a password (PBKDF2) or a raw key. Compatible with openssl enc -pbkdf2.')}>
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        <Panel title={t('Settings')} className="lg:col-span-2">
          <div className="space-y-4">
            <Pills<Direction> label={t('Direction')} value={direction} onChange={setDirection} options={[{ id: 'encrypt', label: t('Encrypt') }, { id: 'decrypt', label: t('Decrypt') }]} />
            <Field label={t('Key from')}>
              <Pills label={t('Key source')} value={source} onChange={changeSource} options={[
                { id: 'password', label: t('Password') },
                { id: 'raw', label: t('Raw key') },
                { id: 'openssl', label: t('OpenSSL enc') },
              ]} />
            </Field>
            <Field label={t('Cipher mode')} hint={effMode === 'GCM' ? t('GCM encrypts and authenticates: a wrong key or edited ciphertext is detected.')
              : effMode === 'CBC' ? t('CBC hides the text but cannot detect tampering. Prefer GCM unless you need CBC for compatibility.')
              : t('ECB has no IV, so equal blocks of text give equal blocks of output and patterns show through. Use it only to read or match data another system produced.')}>
              <Pills<AesMode> label={t('Cipher mode')} value={effMode} onChange={setMode} options={[
                { id: 'GCM', label: 'AES-GCM', disabled: source === 'openssl' },
                { id: 'CBC', label: 'AES-CBC' },
                { id: 'ECB', label: 'AES-ECB', disabled: source !== 'raw' },
              ]} />
              {source !== 'raw' && <p className="text-xs text-gray-500 dark:text-gray-400">{t('AES-ECB needs a raw key. Choose Raw key to use it.')}</p>}
            </Field>
            {source !== 'raw' ? (
              <>
                <Field label={t('Password')} htmlFor="aes-pw">
                  <Input id="aes-pw" type="text" value={password} onChange={(e) => setPassword(e.target.value)} onFocus={selectSample(SAMPLE_PASSWORD)} className={`${inputClass} font-mono`} autoComplete="off" spellCheck={false} />
                </Field>
                <Field label={t('PBKDF2-SHA256 iterations')} htmlFor="aes-iter"
                  hint={source === 'openssl' ? t('openssl enc -pbkdf2 uses 10,000 unless you pass -iter.') : t('OWASP recommends 600,000 for PBKDF2-HMAC-SHA256. Decryption must use the same number.')}>
                  <Input id="aes-iter" type="number" min={1} value={iterations} onChange={(e) => setIterations(e.target.value)} className={inputClass} />
                </Field>
              </>
            ) : (
              <Field label={t('Key (128, 192 or 256 bits)')} htmlFor="aes-key"
                hint={keyEncoding === 'utf8' ? t('Text is used as its UTF-8 bytes and must come to exactly 16, 24 or 32 of them. A shorter password is not a key: use Password instead.') : undefined}>
                <Input id="aes-key" value={key} onChange={(e) => setKey(e.target.value)} className={`${inputClass} font-mono text-xs`} autoComplete="off" spellCheck={false} />
                <div className="flex flex-wrap gap-2 items-center">
                  <Pills<KeyEncoding> label={t('Key encoding')} value={keyEncoding} onChange={setKeyEncoding} options={[{ id: 'hex', label: t('Hex') }, { id: 'base64', label: t('Base64') }, { id: 'utf8', label: t('Text') }]} />
                  <Button type="button" size="sm" variant="outline" onClick={() => newKey(256)}>{t('New 256-bit')}</Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => newKey(128)}>{t('New 128-bit')}</Button>
                </div>
              </Field>
            )}
            {source === 'raw' && direction === 'decrypt' && effMode !== 'ECB' && (
              <Field label={t('IV (optional)')} htmlFor="aes-iv"
                hint={t('Hex or Base64. Leave empty when the IV is the first {count} bytes of the encrypted text, which is how this page writes it.', { count: IV_BYTES[effMode] })}>
                <Input id="aes-iv" value={ivText} onChange={(e) => setIvText(e.target.value)} className={`${inputClass} font-mono text-xs`} autoComplete="off" spellCheck={false} />
              </Field>
            )}
            {source !== 'openssl' && effMode !== 'ECB' && direction === 'encrypt' && (
              <Field label={t('Output format')}>
                <Pills<OutputFormat> label={t('Output format')} value={format} onChange={setFormat} options={[{ id: 'compact', label: t('Compact Base64') }, { id: 'json', label: t('JSON bundle') }]} />
              </Field>
            )}
          </div>
        </Panel>

        <div className="lg:col-span-3 space-y-4 min-w-0">
          {direction === 'encrypt' ? (
            <Panel title={t('Plaintext')}>
              <Textarea aria-label={t('Text to encrypt')} rows={5} value={plaintext} onChange={(e) => setPlaintext(e.target.value)} onFocus={selectSample(SAMPLE_TEXT)} className={`${inputClass} text-sm`} />
            </Panel>
          ) : (
            <Panel title={t('Encrypted text')}>
              <Textarea aria-label={t('Text to decrypt')} rows={5} value={cipherInput} onChange={(e) => setCipherInput(e.target.value)} placeholder={t('Paste Base64, hex, a JSON bundle, or openssl enc -a output')} className={`${inputClass} font-mono text-xs`} spellCheck={false} />
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">{t('Base64 or hex is detected automatically, as are JSON bundles and "Salted__" text from OpenSSL or CryptoJS. Anything else needs the same key source, mode and iterations used to encrypt.')}</p>
            </Panel>
          )}

          {busy && <p className="text-sm text-gray-500 flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{' '}{t('Deriving the key and running AES...')}</p>}
          {error && <Notice tone="error">{error}</Notice>}

          {direction === 'encrypt' && enc && !error && (
            <Panel title={t('AES-{keyBits}-{value} output', { keyBits: enc.keyBits, value: source === 'openssl' ? 'CBC' : effMode })}>
              <div className="space-y-4">
                <OutputBlock label={t('Encrypted')} value={enc.output} filename="encrypted.txt" testId="aes-output" onCopy={() => trackAction('aes_encrypted_copied', { mode: effMode, source })} />
                <Button type="button" variant="outline" size="sm" onClick={sendToDecrypt}><ArrowDown className="h-4 w-4 mr-1" />{' '}{t('Test decrypting it')}</Button>
                <p className="text-xs text-gray-600 dark:text-gray-400">{enc.saltHex
                  ? t('Layout: {layout}. A fresh random salt and IV are used every time, so the output changes even for the same text.', { layout: enc.layout })
                  : enc.ivHex
                    ? t('Layout: {layout}. A fresh random IV is used every time, so the output changes even for the same text.', { layout: enc.layout })
                    : t('Layout: {layout}. The same text and key always give the same output.', { layout: enc.layout })}</p>
                <dl className="grid grid-cols-1 gap-2 text-xs font-mono break-all">
                  {enc.saltHex && <div><dt className="text-gray-500 font-sans">{t('Salt (hex)')}</dt><dd>{enc.saltHex}</dd></div>}
                  {enc.ivHex && <div><dt className="text-gray-500 font-sans">{t('IV (hex)')}</dt><dd>{enc.ivHex}</dd></div>}
                  <div><dt className="text-gray-500 font-sans">{t('Ciphertext (hex)')}</dt><dd>{enc.ciphertextHex.length > 512 ? `${enc.ciphertextHex.slice(0, 512)}...` : enc.ciphertextHex}</dd></div>
                  {enc.tagHex && <div><dt className="text-gray-500 font-sans">{t('GCM tag (hex)')}</dt><dd>{enc.tagHex}</dd></div>}
                </dl>
              </div>
            </Panel>
          )}

          {direction === 'decrypt' && dec !== null && !error && (
            <Panel title={t('Decrypted text')}>
              <p className="text-sm text-green-700 dark:text-green-400 flex items-center gap-1 mb-3"><Unlock className="h-4 w-4" />{' '}{t('Decrypted successfully.')}</p>
              <OutputBlock label={t('Plaintext')} value={dec.text} testId="aes-plaintext" />
              <ul className="text-xs text-gray-600 dark:text-gray-400 mt-3 space-y-1" data-testid="aes-decrypt-notes">
                {dec.inputEncoding === 'hex' && <li>{t('The encrypted text was read as hex.')}</li>}
                {dec.kdf === 'EVP-MD5' && <li>{t('Key and IV came from the password with OpenSSL\'s older derivation and MD5 (EVP_BytesToKey), which is what CryptoJS and openssl enc -md md5 use. It is quick to guess against: re-encrypt with -pbkdf2 or AES-GCM here if the data matters.')}</li>}
                {dec.kdf === 'EVP-SHA256' && <li>{t('Key and IV came from the password with OpenSSL\'s older derivation and SHA-256 (EVP_BytesToKey), which is what openssl enc does without -pbkdf2. It is quick to guess against: re-encrypt with -pbkdf2 or AES-GCM here if the data matters.')}</li>}
                {source === 'raw' && dec.ivFrom === 'prefix' && effMode === 'CBC' && <li>{t('The first 16 bytes were used as the IV. If the start of the text is missing or garbled, the IV came separately: paste it in the IV field.')}</li>}
                {source === 'raw' && dec.ivFrom === 'field' && <li>{t('The IV came from the IV field, and all of the encrypted text was treated as ciphertext.')}</li>}
              </ul>
            </Panel>
          )}

          {opensslCmd && (
            <Panel title={t('Same thing with OpenSSL')}>
              <OutputBlock label={t('Command')} value={opensslCmd} />
              <p className="text-xs text-gray-600 dark:text-gray-400 mt-2">{t('OpenSSL 1.1.1 or later. -A keeps the Base64 on one line, matching this page. OpenSSL asks for the password.')}</p>
            </Panel>
          )}
        </div>
      </div>
    </SecurityShell>
  );
};

export default AesEncryption;
