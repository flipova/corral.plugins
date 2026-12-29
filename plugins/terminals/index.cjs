'use strict';
/**
 * The terminals open in VS Code, a tab each. The view is live (`live: 'terminals'`): Corral itself sends it the list and
 * what each terminal writes; the commands below only type, press, open and close. A phone uses them once the computer
 * agreed (Corral asks there, once per phone).
 */
const say = (corral) => (en, fr) => (corral.language === 'fr' ? fr : en);

async function view(corral, open) {
  const T = say(corral);
  const [items, phones, fleet] = await Promise.all([corral.terminals.list(), corral.terminals.phones(), corral.fleet()]);
  const chosen = items.find((x) => x.id === open) || items.find((x) => x.active) || items[items.length - 1];
  const places = [{ value: '', label: T('The workspace', 'L’espace de travail') }, ...fleet.filter((r) => r.cloned).map((r) => ({ value: r.dir, label: r.name }))];
  return {
    view: {
      kind: 'pages', title: T('Terminals', 'Terminaux'), icon: 'terminal', viewKey: 'terminals', live: 'terminals',
      items, open: chosen?.id || '', tabs: items.map((x) => ({ id: x.id, label: x.name })),
      input: { command: 'type' }, keys: { command: 'key' },
      empty: T('No terminal is open in VS Code. Open one with New.', 'Aucun terminal n’est ouvert dans VS Code. Ouvrez-en un avec Nouveau.'),
      actions: [
        { label: T('New', 'Nouveau'), icon: 'plus', command: 'new', fields: places.length > 1 ? [{ id: 'cwd', label: T('Where', 'Où'), type: 'select', options: places }] : [] },
        { label: T('Screen', 'Écran'), icon: 'copy', command: 'screen', page: 'terminal', title: T('Copies what the terminal shows now: what was there before, a full-screen program', 'Copie ce que montre le terminal : ce qui était là avant, un programme plein écran') },
        { label: T('Close it', 'Le fermer'), icon: 'trash', command: 'close', page: 'terminal', danger: true, confirm: T('The terminal closes, and what runs in it stops.', 'Le terminal se ferme, et ce qui y tourne s’arrête.') },
        ...(phones ? [{ label: T(`Phones (${phones})`, `Téléphones (${phones})`), icon: 'shield', command: 'phones', confirm: T('The phones allowed to use the terminals will have to be allowed again, on this computer.', 'Les téléphones autorisés à utiliser les terminaux devront l’être de nouveau, sur cet ordinateur.') }] : []),
      ],
    },
  };
}

module.exports = {
  open: (_args, corral) => view(corral),
  async type({ terminal, text = '' }, corral) { await corral.terminals.type(String(terminal), String(text)); },
  async key({ terminal, key }, corral) { await corral.terminals.key(String(terminal), String(key)); },
  async new({ cwd } = {}, corral) { return view(corral, await corral.terminals.create({ cwd: cwd || undefined })); },
  async screen({ terminal }, corral) { await corral.terminals.screen(String(terminal)); },
  async close({ terminal }, corral) { await corral.terminals.close(String(terminal)); return view(corral); },
  async phones(_args, corral) { await corral.terminals.forget(); return view(corral); },
};
