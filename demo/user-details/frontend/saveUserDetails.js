// DEMO — browser code for the "User details" form. Uses the shared apiClient (timeout, requestId,
// error envelope); Claude is never called from the browser (spec §6.1, §7.1).
import { apiRequest } from '../../apiClient';

export async function saveUserDetails(details) {
  return apiRequest('/api/users', { method: 'POST', body: details });
}

// "Suggest a short bio" button — goes through the Node API (demo/user-details/api.js).
export async function suggestBio(details) {
  const { bio } = await apiRequest('/api/users/bio', {
    method: 'POST',
    body: { firstName: details.firstName },
  });
  return bio;
}
