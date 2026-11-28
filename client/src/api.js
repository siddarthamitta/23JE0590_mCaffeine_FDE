export async function requestJson(path, { json, ...options } = {}) {
  if (json !== undefined) {
    options.headers = { ...options.headers, 'Content-Type': 'application/json' };
    options.body = JSON.stringify(json);
  }

  let response;
  try {
    response = await fetch(path, { credentials: 'same-origin', ...options });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new Error('Could not reach the server. Try again.');
  }

  if (response.status === 204) return;

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error || 'The request failed. Try again.');
    error.status = response.status;
    error.details = data;
    throw error;
  }
  if (data === null) {
    throw new Error('The server returned an unexpected response.');
  }
  return data;
}
