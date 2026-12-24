import React from 'react';

const SCRIPT_URL =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let loading: Promise<void> | undefined;

function loadScript() {
  if (window.turnstile) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      loading = undefined; // let a later mount try again
      script.remove();
      reject(new Error('Turnstile failed to load'));
    };
    document.head.appendChild(script);
  });
  return loading;
}

type Props = {
  siteKey: string;
  /** Called with a token when the check passes, and '' when it lapses. */
  onToken: (token: string) => void;
};

/**
 * Cloudflare Turnstile widget. Each token works once: remount the component
 * (change its `key`) to get a new one. `onToken` must be stable.
 */
export default function Turnstile({ siteKey, onToken }: Props) {
  const container = React.useRef<HTMLDivElement>(null);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    let widgetId: string | undefined;
    let cancelled = false;
    onToken('');
    loadScript().then(
      () => {
        if (cancelled || !container.current) return;
        widgetId = window.turnstile?.render(container.current, {
          sitekey: siteKey,
          callback: onToken,
          'expired-callback': () => onToken(''),
          'error-callback': () => onToken(''),
        });
      },
      () => {
        if (!cancelled) setFailed(true);
      }
    );
    return () => {
      cancelled = true;
      if (widgetId) window.turnstile?.remove(widgetId);
    };
  }, [siteKey, onToken]);

  if (failed) {
    return (
      <p role="alert">
        Couldn't load the verification check. Reload the page to try again.
      </p>
    );
  }
  return <div ref={container} />;
}
