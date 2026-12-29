'use strict';
/**
 * The Markdown documents at the root of a project, a tab each. Corral lays the text out and follows the links from one
 * page to another; this only says which projects and documents there are, and reads the one that is open, each time.
 */
const MD = /\.(?:md|markdown)$/i;
// the workspace itself, as a project: its documents beside the repositories
const ROOT = '.';

/** The Markdown files of a folder: README first (README.fr.md after it), then by name. */
function documentsOf(names) {
  const first = (n) => (/^readme\.md$/i.test(n) ? 0 : /^readme\b/i.test(n) ? 1 : 2);
  return names.filter((n) => MD.test(n) && !n.startsWith('.')).sort((a, b) => first(a) - first(b) || a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
}

/** The projects of the workspace that have a document at their root: { id, dir, docs }. */
async function projects(corral) {
  const fleet = (await corral.fleet()).filter((r) => r.cloned);
  const root = await corral.list('').catch(() => []);
  const known = new Set(fleet.map((r) => r.name));
  // the other folders beside the repositories (the starter folder) count too
  const others = root.filter((n) => !known.has(n) && !n.startsWith('.') && !n.includes('.md') && n !== 'node_modules').map((n) => ({ name: n, dir: n }));
  const all = await Promise.all([...fleet, ...others].map(async (r) => ({ id: r.name, dir: r.dir, docs: documentsOf(await corral.list(r.dir).catch(() => [])) })));
  return [{ id: ROOT, dir: '', docs: documentsOf(root) }, ...all].filter((p) => p.docs.length);
}

module.exports = {
  documentsOf,

  async open({ repo, open } = {}, corral) {
    const T = (en, fr) => (corral.language === 'fr' ? fr : en);
    const list = await projects(corral);
    const project = list.find((p) => p.id === repo) || (repo ? { id: repo, dir: repo, docs: [] } : list[0]) || { id: '', dir: '', docs: [] };
    const doc = project.docs.includes(open) ? open : project.docs[0];
    const file = doc && (project.dir ? project.dir + '/' + doc : doc);
    const page = file ? await corral.page(file).catch((e) => ({ text: T('This document could not be read: ', 'Ce document n’a pas pu être lu : ') + e.message, images: {} })) : undefined;
    return {
      view: {
        kind: 'pages', title: T('Project pages', 'Pages du projet'), icon: 'docs', viewKey: project.id,
        tabs: project.docs.map((n) => ({ id: n, label: n.replace(MD, ''), title: n })), open: doc || '',
        choose: { command: 'open', args: { repo: project.id } },
        choice: { id: 'repo', label: T('Project', 'Projet'), value: project.id, command: 'open', options: list.map((p) => ({ value: p.id, label: p.id === ROOT ? T('Workspace', 'Espace de travail') : p.id })) },
        page: page && { ...page, folder: project.dir || ROOT },
        empty: T('No Markdown document at the root of this project.', 'Aucun document Markdown à la racine de ce projet.'),
        actions: [
          ...(file ? [{ label: T('Edit', 'Modifier'), icon: 'edit', file }] : []),
          { label: T('Read again', 'Relire'), icon: 'refresh', command: 'open', args: { repo: project.id, ...(doc ? { open: doc } : {}) } },
        ],
      },
    };
  },
};
