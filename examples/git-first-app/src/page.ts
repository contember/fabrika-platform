export const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>My notes</title>
<style>
body { max-width: 48rem; margin: 3rem auto; padding: 0 1rem; font: 1rem/1.5 system-ui; }
label, input, textarea { display: block; width: 100%; box-sizing: border-box; }
input, textarea, button { font: inherit; padding: .5rem; margin-bottom: .5rem; }
article { border-top: 1px solid #aaa; padding: 1rem 0; }
article p { white-space: pre-wrap; } button { margin-right: .5rem; }
</style>
<h1>My notes</h1>
<p>Only you can read and change these notes.</p>
<form id="create">
<label for="title">Title</label><input id="title" name="title" required maxlength="200">
<label for="body">Note</label><textarea id="body" name="body" maxlength="10000" rows="4"></textarea>
<button>Create note</button>
</form>
<p id="status" role="status"></p>
<section id="notes" aria-label="Your notes"></section>
<script type="module">
const status = document.querySelector('#status');
const form = document.querySelector('#create');
async function api(path, method = 'GET', body) {
  const response = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!response.ok) throw new Error('Request failed (' + response.status + '). Reload to sign in if your session expired.');
  return response.status === 204 ? null : response.json();
}
async function refresh() {
  const { notes } = await api('/api/notes');
  document.querySelector('#notes').replaceChildren(...notes.map(note => {
    const article = document.createElement('article');
    const heading = document.createElement('h2'); heading.textContent = note.title;
    const body = document.createElement('p'); body.textContent = note.body;
    const edit = document.createElement('button'); edit.textContent = 'Edit';
    edit.onclick = () => run(async () => {
      const title = prompt('Title', note.title); if (title === null) return;
      const body = prompt('Note', note.body); if (body === null) return;
      await api('/api/notes/' + note.id, 'PUT', { title, body }); await refresh();
    });
    const remove = document.createElement('button'); remove.textContent = 'Delete';
    remove.onclick = () => run(async () => { await api('/api/notes/' + note.id, 'DELETE'); await refresh(); });
    article.append(heading, body, edit, remove); return article;
  }));
}
async function run(action) {
  status.textContent = '';
  try { await action(); } catch (error) { status.textContent = error.message; }
}
form.onsubmit = event => {
  event.preventDefault();
  run(async () => {
    const data = new FormData(form);
    await api('/api/notes', 'POST', { title: data.get('title'), body: data.get('body') });
    form.reset(); await refresh();
  });
};
run(refresh);
</script>
</html>`
