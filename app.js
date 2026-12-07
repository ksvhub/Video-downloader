'use strict';

const form = document.querySelector('#download-form');
const input = document.querySelector('#url');
const submit = document.querySelector('#submit');
const status = document.querySelector('#status');
const paste = document.querySelector('#paste');

function message(text, type = '') {
  status.className = `status ${type}`;
  status.textContent = text;
}

paste.addEventListener('click', async () => {
  try {
    input.value = await navigator.clipboard.readText();
    input.focus();
    message('');
  } catch {
    message('Clipboard access is unavailable. Paste the link into the field manually.', 'error');
  }
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  submit.disabled = true;
  message('Preparing your download. Longer videos and carousels can take a while…', 'working');
  try {
    const response = await fetch('/api/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: input.value.trim() })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not start the download.');

    while (true) {
      const progressResponse = await fetch(`/api/download/${result.id}`, { cache: 'no-store' });
      const progress = await progressResponse.json();
      if (!progressResponse.ok || progress.status === 'error') throw new Error(progress.error || 'Download failed.');
      if (progress.status === 'ready') {
        message('Your file is ready. Your download should start now.', 'success');
        const link = document.createElement('a');
        link.href = `/api/download/${result.id}/file`;
        link.textContent = 'Download file';
        link.className = 'file-link';
        status.append(' ', link);
        link.click();
        break;
      }
      if (progress.progress && progress.progress !== status.textContent) message(progress.progress, 'working');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } catch (error) {
    message(error.message || 'Something went wrong. Please try again.', 'error');
  } finally {
    submit.disabled = false;
  }
});
