const ROUTE = '/api/tailscale-setup';
const LABELS = {
  ready: 'available',
  needs_verification: 'ready to verify',
  verified: 'verified',
  permission_required: 'permission needed',
  certificate_error: 'certificate needed',
  unavailable: 'unavailable',
  conflict: 'port or route conflict',
  listener_error: 'verification failed',
  error: 'setup failed',
};

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

/**
 * Append tailscaleSetupBlock({ api }) in Connections. api(method, path, body)
 * uses the local app origin. onVerified optionally receives the verified
 * Handoff endpoint when it first appears or changes while this block is open.
 */
export function tailscaleSetupBlock({ api, onVerified }) {
  const href = new URL('./tailscale-setup.css', import.meta.url).href;
  if (!document.getElementById('tailscale-setup-style')) {
    const stylesheet = node('link');
    stylesheet.id = 'tailscale-setup-style';
    stylesheet.rel = 'stylesheet';
    stylesheet.href = href;
    document.head.append(stylesheet);
  }
  const section = node('section', 'conn-block tailscale-setup');
  const title = node('h3', 'conn-title', 'Tailscale for Handoff');
  const state = node('span', 'conn-state');
  const notice = node('p', 'panel-note');
  notice.setAttribute('role', 'status');
  const details = node('div', 'tailscale-setup-details');
  const actions = node('div', 'tailscale-setup-actions');
  title.append(state);
  section.append(title, notice, details, actions);

  let busy = false;
  let lastEndpoint;
  function button(label, click, primary = false) {
    const control = node('button', primary ? 'btn btn-brain' : 'btn', label);
    control.type = 'button';
    control.addEventListener('click', click);
    return control;
  }

  function render(view) {
    const { status, message, proposal, manual, verified } = view;
    state.textContent = LABELS[status] || status;
    state.classList.toggle('is-on', status === 'verified');
    details.replaceChildren();
    notice.textContent = message;
    if (proposal) {
      details.append(
        node('p', 'panel-note', status === 'verified' ? 'Handoff address' : 'Proposed Handoff address'),
        node('code', 'tailscale-setup-address', proposal.endpoint),
      );
    }
    if (manual) {
      details.append(
        node('p', 'panel-note', `Run this command in ${manual.shell} on this device.`),
        node('pre', 'tailscale-setup-command'),
      );
      details.lastChild.append(node('code', '', manual.command));
    }
    if (status === 'certificate_error') {
      const help = node('a', 'tailscale-setup-help', 'Tailscale HTTPS setup');
      help.href = 'https://tailscale.com/docs/features/tailscale-serve';
      help.target = '_blank';
      help.rel = 'noopener noreferrer';
      details.append(help);
    }
    actions.replaceChildren();
    if (proposal && !proposal.configured && !['permission_required', 'certificate_error'].includes(status)) {
      actions.append(button('Enable private route', () => {
        const query = new URLSearchParams({ endpoint: proposal.endpoint });
        void request('POST', `${ROUTE}/setup?${query}`, 'Enabling private route…');
      }, true));
    }
    if (proposal && (proposal.configured || manual || status === 'certificate_error')) {
      actions.append(button('Verify', () => void request('POST', ROUTE + '/verify', 'Verifying private route…'), status !== 'verified'));
    }
    actions.append(button('Check again', () => void request()));
    const endpoint = status === 'verified' ? verified?.endpoint : undefined;
    if (endpoint && endpoint !== lastEndpoint) onVerified?.(endpoint);
    lastEndpoint = endpoint;
  }

  async function request(method = 'GET', path = ROUTE, progress = 'Checking this device…') {
    if (busy) return;
    busy = true;
    actions.querySelectorAll('button').forEach(button => { button.disabled = true; });
    notice.textContent = progress;
    try {
      render(await api(method, path, method === 'POST' ? {} : undefined));
    } catch (error) {
      render({ status: 'unavailable', message: error.message });
    } finally {
      busy = false;
    }
  }

  void request();
  return section;
}
