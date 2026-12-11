// Calls the Node API (demo/api/summaries.js); Claude is never called from the browser (spec §6.1).
import { apiRequest } from '../apiClient';

export function SummaryButton({ text }) {
  const onClick = async () => {
    await apiRequest('/api/summaries', { method: 'POST', body: { text } });
  };
  return <button onClick={onClick}>Summarize</button>;
}
