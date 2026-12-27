// Pure streaming merge for timeline reloads (no Rune dependencies).
// A reload replaces everything streamed before it was requested; only the deltas
// received while it was in flight survive, minus the part the response already has.

export interface StreamingMergeMessage {
  readonly role: string;
  readonly text: string;
}

function lastAssistantText(messages: readonly StreamingMergeMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message && message.role === "assistant") return message.text;
  }
  return "";
}

export function mergeStreamingAfterReload(
  textAtRequest: string,
  currentText: string,
  messages: readonly StreamingMergeMessage[],
): string {
  const received = currentText.startsWith(textAtRequest)
    ? currentText.slice(textAtRequest.length)
    : currentText;
  if (!received) return "";
  const responseText = lastAssistantText(messages);
  if (responseText.includes(received)) return "";
  const maxOverlap = Math.min(responseText.length, received.length);
  for (let length = maxOverlap; length > 0; length -= 1) {
    if (responseText.endsWith(received.slice(0, length))) return received.slice(length);
  }
  return received;
}
