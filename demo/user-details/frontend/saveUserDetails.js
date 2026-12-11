// DEMO ONLY — browser code for the "User details" form. Deliberately breaks error-handling-spec.md.
import Anthropic from '@anthropic-ai/sdk'; // EH006: Claude API used directly in the browser

export async function saveUserDetails(details) {
  // EH007: no timeout — the form can hang forever if the API is slow
  const res = await fetch('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(details),
  });
  return res.json();
}

// "Suggest a short bio" button
export async function suggestBio(details) {
  const client = new Anthropic({ dangerouslyAllowBrowser: true });
  const msg = await client.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 200,
    messages: [{ role: 'user', content: `Write a one-line bio for ${details.firstName}` }],
  });
  return msg.content[0].text;
}
