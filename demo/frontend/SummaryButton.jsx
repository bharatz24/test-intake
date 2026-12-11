// DEMO ONLY — deliberately breaks error-handling-spec.md §6.1.
import Anthropic from '@anthropic-ai/sdk'; // EH006: Claude API called from the browser

export function SummaryButton({ text }) {
  const onClick = async () => {
    const client = new Anthropic({ dangerouslyAllowBrowser: true });
    await client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 1024, messages: [{ role: 'user', content: text }] });
  };
  return <button onClick={onClick}>Summarize</button>;
}
