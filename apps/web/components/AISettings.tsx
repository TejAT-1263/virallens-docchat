import { useState } from 'react';
import { Eye, EyeOff, KeyRound } from 'lucide-react';
import { API_URL, type AppConfig, type PersonalChat, type Provider } from '@/lib/api';
import { Button, Modal } from './ui';

export const names = { openai: 'OpenAI', gemini: 'Google Gemini', anthropic: 'Anthropic Claude' };

export function AISettings({ config, active, onChange, onClose }: {
  config: AppConfig;
  active?: PersonalChat;
  onChange: (choice?: PersonalChat) => void;
  onClose: () => void;
}) {
  const [provider, setProvider] = useState<Provider>(active?.provider ?? 'openai');
  const [key, setKey] = useState(active?.apiKey ?? '');
  const [model, setModel] = useState(active?.model ?? config.chatModels[provider]);
  const [visible, setVisible] = useState(false);
  const url = new URL(API_URL || location.origin, location.origin);
  const secure = window.isSecureContext && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  const valid = /^[!-~]{8,1024}$/.test(key.trim()) && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(model.trim());
  const field = 'mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal focus:outline-accent-600';
  return (
    <Modal title="AI settings" onClose={onClose}>
      <form className="space-y-4 text-sm text-slate-800" autoComplete="off" onSubmit={(event) => {
        event.preventDefault();
        if (secure && valid) onChange({ provider, model: model.trim(), apiKey: key.trim() });
      }}>
        <div className="rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-600">
          Server default · {config.demoMode ? 'Extractive demo' : config.llm.model}<br />
          Search and upload processing stay on the server’s configured providers.
        </div>
        <label className="block font-medium">Answer provider
          <select className={field} value={provider} onChange={(event) => {
            const next = event.target.value as Provider;
            setProvider(next);
            setKey('');
            setVisible(false);
            setModel(config.chatModels[next]);
          }}>
            {Object.entries(names).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label className="block font-medium">Model ID
          <input className={field} value={model} autoCapitalize="none" spellCheck={false} maxLength={120}
            onChange={e => setModel(e.target.value)} required />
        </label>
        <div>
          <label className="font-medium" htmlFor="personal-key">{names[provider]} API key</label>
          <div className="relative">
            <input id="personal-key" type={visible ? 'text' : 'password'} autoComplete="new-password"
              spellCheck={false} autoCapitalize="none" disabled={!secure} className={field + ' pr-11'}
              placeholder="Paste your API key" value={key} maxLength={1024} onChange={e => setKey(e.target.value)} />
            <button type="button" aria-label={visible ? 'Hide key' : 'Show key'} className="absolute right-3 top-3.5"
              onClick={() => setVisible(!visible)}>{visible ? <EyeOff size={17} /> : <Eye size={17} />}</button>
          </div>
        </div>
        {!secure ? <p role="alert">Use localhost or HTTPS for both the app and API to enter a key.</p> :
          <p className="text-xs leading-5 text-slate-600">
            This tab keeps your key until you refresh, sign out or clear it. Each question sends it through
            DocChat to {names[provider]} with relevant passages and, for follow-ups, recent chat history.
            Your provider may charge for use. The first question tests the key.
          </p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {active && <Button type="button" variant="ghost" className="mr-auto text-red-700" onClick={() => onChange()}>Clear key</Button>}
          <Button type="button" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!secure || !valid}><KeyRound size={14} /> Use in this tab</Button>
        </div>
      </form>
    </Modal>
  );
}
