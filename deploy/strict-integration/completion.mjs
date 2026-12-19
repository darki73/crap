// Check the Claude SSE payload. Errors and ordinary text can mention "message_stop".
export function hasMessageStop(text) {
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5))
      .join("\n");
    if (!data || data.trim() === "[DONE]") continue;
    try {
      if (JSON.parse(data)?.type === "message_stop") return true;
    } catch {
      // A disconnected stream may end partway through a JSON event.
    }
  }
  return false;
}
