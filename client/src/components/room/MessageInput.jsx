import { Clipboard, Code2, Paperclip, Send } from "lucide-react";
import { useRef, useState } from "react";

export function MessageInput({ onSend, onSendClipboard, onSendCode, onSendFile, rateLimitHint }) {
  const [value, setValue] = useState("");
  const [mode, setMode] = useState("text");
  const [clipboardStatus, setClipboardStatus] = useState("");
  const [sendError, setSendError] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef(null);
  const retryRef = useRef(null);

  const handleSubmit = async (event) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!trimmed) return;
    const id = retryRef.current?.content === trimmed ? retryRef.current.id : crypto.randomUUID();
    retryRef.current = null;
    setSendError("");
    setValue("");
    let sent = false;
    try { sent = await (mode === "code" ? onSendCode(trimmed, id) : onSend(trimmed, id)); }
    catch { sent = false; }
    if (!sent) {
      retryRef.current = { content: trimmed, id };
      setValue((current) => current || trimmed);
      setSendError("Could not send. Your text is saved here so you can try again.");
    }
  };

  const handleClipboard = async () => {
    setClipboardStatus("");
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) { setClipboardStatus("Clipboard is empty."); return; }
      const sent = await onSendClipboard(text.trim());
      setClipboardStatus(sent ? "Clipboard shared." : "Could not share clipboard. Try again.");
    } catch {
      setClipboardStatus("Clipboard access unavailable. Paste into the message field instead.");
    }
  };

  const handleFiles = (files) => Array.from(files).forEach((file) => void onSendFile(file));
  const handleDrop = (event) => {
    event.preventDefault();
    setDragActive(false);
    if (event.dataTransfer.files.length) handleFiles(event.dataTransfer.files);
  };

  return <div className="ds-composer" onDragOver={(event) => { event.preventDefault(); setDragActive(true); }} onDragLeave={(event) => { event.preventDefault(); setDragActive(false); }} onDrop={handleDrop}>
    {dragActive && <div className="ds-composer-drop" role="status">Drop files to share with the room</div>}
    <div className="ds-composer-top">
      <div className="ds-composer-modes" role="group" aria-label="Message type">
        <button type="button" className={mode === "text" ? "selected" : ""} aria-pressed={mode === "text"} onClick={() => setMode("text")}>Message</button>
        <button type="button" className={mode === "code" ? "selected" : ""} aria-pressed={mode === "code"} onClick={() => setMode("code")}><Code2 size={16} aria-hidden="true" /> Code</button>
      </div>
      <span className="ds-composer-hint">Share with everyone in this room</span>
    </div>
    <input ref={fileInputRef} type="file" multiple hidden onChange={(event) => { if (event.target.files?.length) handleFiles(event.target.files); event.target.value = ""; }} />
    <form className="ds-composer-form" onSubmit={handleSubmit}>
      <button type="button" className="ds-composer-icon" onClick={() => fileInputRef.current?.click()} aria-label="Attach files" title="Attach files"><Paperclip size={19} aria-hidden="true" /></button>
      <button type="button" className="ds-composer-icon" onClick={() => void handleClipboard()} aria-label="Share clipboard" title="Share clipboard"><Clipboard size={19} aria-hidden="true" /></button>
      {mode === "code" ? <textarea aria-label="Code snippet" value={value} onChange={(event) => { setValue(event.target.value); setSendError(""); }} placeholder="Paste a code snippet…" rows={3} /> : <input type="text" aria-label="Message to room" value={value} onChange={(event) => { setValue(event.target.value); setSendError(""); }} placeholder="Message or link…" />}
      <button type="submit" className="ds-composer-send" disabled={!value.trim()} aria-label={mode === "code" ? "Share code" : "Send message"}><Send size={18} aria-hidden="true" /><span>Send</span></button>
    </form>
    {(sendError || rateLimitHint || clipboardStatus) && <p className={`ds-composer-feedback ${sendError ? "error" : ""}`} role="status" aria-live="polite">{sendError || rateLimitHint || clipboardStatus}</p>}
  </div>;
}
