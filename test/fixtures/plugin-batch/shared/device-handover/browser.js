function pairingMessage(status) {
  const { role, localName, peerName, active, inProgress, online } = status;
  if (!role) return 'No device pair is configured.';
  if (inProgress) return `Moving the inbox between ${localName} and ${peerName}…`;
  if (role === 'receiver') {
    return active === 'local' ? `${localName} owns the inbox. Use the controller to take it back.` : `${localName} is waiting for a handover from ${peerName}.`;
  }
  const owner = active === 'remote' ? peerName : localName;
  const connection = online === true ? `${peerName} is reachable.`
    : online === false ? `${peerName} is unreachable.` : `Checking the connection to ${peerName}.`;
  return `${owner} owns the inbox. ${connection}`;
}

export function mount({ h, readLocal, openSettings }) {
  let disposed = false;
  return {
    settings(body) {
      const state = h('p', { class: 'panel-note', role: 'status' });
      const setup = h('p', { class: 'panel-note' });
      const refresh = h('button', { type: 'button', class: 'btn btn-quiet', onclick: load }, 'Refresh status');
      const connection = openSettings && h('button', {
        type: 'button', class: 'btn btn-quiet', onclick: () => openSettings('connections'),
      }, 'Open Connections');
      body.append(state, setup, h('div', { class: 'repo-pick' }, refresh, connection));
      void load();

      async function load() {
        if (disposed || refresh.disabled) return;
        refresh.disabled = true;
        state.textContent = 'Checking the device pair…';
        setup.textContent = '';
        try {
          const status = await readLocal('/api/device-handover');
          if (disposed) return;
          state.textContent = pairingMessage(status);
          if (status.managesCandidates && status.role !== 'receiver') {
            setup.textContent = 'Register and select a receiver in Connections. Use the inbox status menu to hand over or take back the inbox.';
          } else if (!status.role) {
            setup.textContent = 'Set deviceHandover in config.json on both installations. Give one the controller role and the other the receiver role. Put the receiver’s private-network origin in peerUrl on the controller, and configure both to use the same data repository and branch.';
          } else if (!status.sharedDataConfigured) {
            setup.textContent = 'Configure the shared data repository on both devices before transferring the inbox.';
          } else {
            setup.textContent = 'Use the controller’s inbox status menu to hand over or take back the inbox.';
          }
        } catch {
          if (!disposed) state.textContent = 'Device handover status is unavailable.';
        } finally {
          if (!disposed) refresh.disabled = false;
        }
      }
    },
    update() {},
    dispose() { disposed = true; },
  };
}
