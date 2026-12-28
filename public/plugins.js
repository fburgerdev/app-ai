// Installed plugin code loads on demand. State and asset URLs use its ID, so a
// library can be removed or moved without changing the saved preferences.
export function createPluginHost({ context, request, reportError, sleepSchedule, settingsChanged = () => {} }) {
  const active = new Map();
  let states = {};
  let activation = 0;
  const entry = (id) => Object.hasOwn(states, id) ? states[id] || {} : {};

  function remove(id, plugin) {
    active.delete(id);
    try { plugin.instance?.dispose(); }
    catch (error) { reportError(error); }
    finally {
      plugin.button?.remove();
      plugin.style?.remove();
      context.setToolbarLinks(id, []);
      settingsChanged(id);
    }
  }

  async function start(info, plugin) {
    const { id } = info;
    const base = `/api/plugins/${id}`;
    try {
      const { mount } = await import(`${base}/browser.js?activation=${++activation}`);
      if (active.get(id) !== plugin) return;
      if (info.style) {
        plugin.style = document.createElement('link');
        plugin.style.rel = 'stylesheet';
        plugin.style.href = `${base}/style.css`;
        document.head.append(plugin.style);
      }
      if (info.toolbar && !document.getElementById(info.toolbar.id)) {
        plugin.button = document.createElement('button');
        plugin.button.id = info.toolbar.id;
        plugin.button.className = 'top-btn';
        plugin.button.type = 'button';
        context.placeButton(id, plugin.button);
      }
      plugin.instance = mount({
        ...context,
        button: plugin.button,
        read: () => entry(id).data,
        dispatch: (action, value) => request(id, { action, value }),
        ...(info.inbox?.requests && {
          currentThreadId: context.currentThreadId,
          request: async (action, value) => {
            if (active.get(id) !== plugin || entry(id).enabled !== true) throw new Error('Plugin is off');
            const response = await fetch(`${base}/request`, {
              method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action, value }),
            });
            if (active.get(id) !== plugin || entry(id).enabled !== true) throw new Error('Plugin is off');
            if (response.ok && response.headers.get('Content-Type') === 'image/jpeg') return response.blob();
            const result = await response.json().catch(() => null);
            if (!response.ok) throw Object.assign(new Error(result?.error || 'Plugin request failed.'), {
              code: result?.code, status: response.status,
            });
            return result;
          },
          ...(info.inbox.oauth && { callbackUrl: new URL(`${base}/oauth/callback`, window.location.origin).href }),
        }),
        causeFocus: id === 'wellbeing' && info.causeFocus === true,
        ...((id === 'wellbeing' && info.sleepSchedule) && { sleepSchedule: {
          ...sleepSchedule,
          save: (patch) => {
            if (active.get(id) !== plugin || entry(id).enabled !== true) throw new Error('Wellbeing is off');
            return sleepSchedule.save(patch);
          },
        } }),
        setToolbarLinks: (links) => {
          if (active.get(id) === plugin) context.setToolbarLinks(id, links);
        },
      });
      plugin.startingSleepScreen = false;
      context.arrangeToolbar();
      settingsChanged(id);
    } catch (error) {
      if (active.get(id) !== plugin) return;
      remove(id, plugin);
      // A broken plugin can be turned off in Settings. Retry on the next enable.
      active.set(id, { revision: info.revision });
      reportError(new Error(`${info.name}: ${error.message}`));
    }
  }

  return {
    fillSettings(id, body) {
      active.get(id)?.instance?.settings?.(body);
    },
    refresh(entries, nextStates) {
      states = nextStates || {};
      const wanted = new Set(entries.filter(({ id }) => entry(id).enabled === true).map(({ id }) => id));
      for (const [id, plugin] of active) {
        const info = entries.find(entry => entry.id === id);
        if (!wanted.has(id) || plugin.revision !== info.revision) remove(id, plugin);
      }
      for (const info of entries) {
        if (!wanted.has(info.id)) continue;
        const plugin = active.get(info.id);
        if (plugin) {
          try { plugin.instance?.update?.(); } catch (error) { reportError(error); }
        } else {
          const next = { revision: info.revision, startingSleepScreen: info.sleepSchedule };
          active.set(info.id, next);
          void start(info, next);
        }
      }
    },
    get startingSleepScreen() {
      return active.get('wellbeing')?.startingSleepScreen === true;
    },
  };
}
