import { useState, useRef, useEffect, useCallback } from 'react';
import { API_BASE_URL } from '../api/baseUrl';
import Icon from './Icon';
import './Chat.css';

interface BookRecommendation {
  book_id: number;
  title: string;
  author: string;
  relevance_score: number;
  reason: string;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  books?: BookRecommendation[];
  timestamp: Date;
  error?: boolean;
}

interface ChatProps {
  open: boolean;
  onClose: () => void;
  username: string;
  password: string;
  onBookClick: (bookId: number, title: string) => void;
}

const WELCOME_MESSAGE: ChatMessage = {
  role: 'assistant',
  content: 'Ask for a recommendation, or describe a book you half remember.',
  timestamp: new Date(),
};

// Quick-start prompts that teach users what the assistant can do
const SUGGESTIONS = [
  'Recommend science fiction',
  'Something about entrepreneurship',
  'Books for learning to code',
  'A mystery novel',
];

function Chat({ open, onClose, username, password, onBookClick }: ChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([WELCOME_MESSAGE]);
  const [inputMessage, setInputMessage] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [lastFailedMessage, setLastFailedMessage] = useState<string | null>(null);
  // The deployed Worker answers /api/ai/chat with 501 until Act 2
  // (the AI containers are out). That is a known, honest state — not
  // a connection problem — so it gets its own flag: no "check your
  // connection" message and no retry button that can never succeed.
  const [assistantUnavailable, setAssistantUnavailable] = useState(false);
  const windowRef = useRef<HTMLElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Keep the newest message in view, scrolling only the list, not the page
  useEffect(() => {
    messagesRef.current?.scrollTo({ top: messagesRef.current.scrollHeight });
  }, [messages, isLoading, open]);

  // Focus moves in when the chat opens and back to its opener when it closes
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const input = inputRef.current;
    if (input && !input.disabled) input.focus();
    else windowRef.current?.focus();
    return () => {
      if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
    };
  }, [open]);

  const sendMessage = useCallback(async (text?: string) => {
    const messageText = (text ?? inputMessage).trim();
    if (!messageText || isLoading) return;

    const userMessage: ChatMessage = {
      role: 'user',
      content: messageText,
      timestamp: new Date(),
    };

    setMessages((prev) => [...prev, userMessage]);
    setInputMessage('');
    setLastFailedMessage(null);
    setIsLoading(true);

    try {
      // Build context from the previous user messages (last 3)
      const context = messages
        .filter((msg) => msg.role === 'user')
        .slice(-3)
        .map((msg) => msg.content);

      const response = await fetch(`${API_BASE_URL}/api/ai/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Basic ${btoa(`${username}:${password}`)}`,
        },
        body: JSON.stringify({ message: messageText, context }),
      });

      if (response.status === 501) {
        // Honest unavailable state (see assistantUnavailable above):
        // say plainly that the assistant is not available yet, and
        // do NOT arm the retry path — retrying cannot succeed until
        // Act 2 wires the AI service back up.
        setAssistantUnavailable(true);
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            content: 'The book assistant isn’t available yet. It’s planned for a later release. You can still browse and search the catalogue.',
            timestamp: new Date(),
          },
        ]);
        return;
      }

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();

      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: data.reply,
          books: data.books && data.books.length > 0 ? data.books : undefined,
          timestamp: new Date(),
        },
      ]);
    } catch (error) {
      console.error('Error sending message:', error);
      setLastFailedMessage(messageText);
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: 'The assistant couldn’t be reached. Check your connection and try again.',
          timestamp: new Date(),
          error: true,
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  }, [inputMessage, isLoading, messages, username, password]);

  const retryLastMessage = () => {
    if (!lastFailedMessage) return;
    // Drop the failed exchange before retrying so the transcript stays clean
    setMessages((prev) => prev.slice(0, -2));
    sendMessage(lastFailedMessage);
  };

  const startNewChat = () => {
    setMessages([{ ...WELCOME_MESSAGE, timestamp: new Date() }]);
    setLastFailedMessage(null);
    inputRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  const showSuggestions = messages.length <= 1 && !isLoading && !assistantUnavailable;

  if (!open) return null;

  return (
    <section
      ref={windowRef}
      className="chat"
      role="dialog"
      aria-label="Book assistant"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="chat-head">
        <div>
          <h2>Book assistant</h2>
          <p>Answers are written by AI</p>
        </div>
        <button type="button" className="btn" onClick={startNewChat} disabled={isLoading}>
          New chat
        </button>
        <button type="button" className="btn btn-icon" onClick={onClose} aria-label="Close chat">
          <Icon name="close" />
        </button>
      </div>

      <div className="chat-messages" ref={messagesRef} role="log" aria-label="Conversation" tabIndex={0}>
        {messages.map((msg, idx) => (
          <div key={idx} className={`chat-message chat-${msg.role}${msg.error ? ' chat-failed' : ''}`}>
            <p>{msg.content}</p>
            {msg.error && lastFailedMessage && (
              <button type="button" className="btn btn-line" onClick={retryLastMessage}>
                Try again
              </button>
            )}
            {msg.books?.map((book) => (
              <button
                key={book.book_id}
                type="button"
                className="chat-book"
                onClick={() => {
                  onClose();
                  onBookClick(book.book_id, book.title);
                }}
              >
                <strong>{book.title}</strong>
                <span>{book.author}</span>
                <span>{book.reason}</span>
                <span>{(book.relevance_score * 100).toFixed(0)} percent match. Show on the shelf</span>
              </button>
            ))}
            {idx > 0 && (
              <time dateTime={msg.timestamp.toISOString()}>
                {msg.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </time>
            )}
          </div>
        ))}
        {isLoading && <p className="chat-message chat-assistant">Looking through the shelves</p>}
      </div>

      {showSuggestions && (
        <div className="chat-suggestions" role="group" aria-label="Suggested questions">
          {SUGGESTIONS.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              className="btn btn-line"
              onClick={() => sendMessage(suggestion)}
            >
              {suggestion}
            </button>
          ))}
        </div>
      )}

      <div className="chat-foot">
        <div className="chat-entry field">
          <textarea
            ref={inputRef}
            value={inputMessage}
            onChange={(e) => setInputMessage(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={assistantUnavailable ? 'Not available yet' : 'Ask about books'}
            rows={1}
            disabled={isLoading || assistantUnavailable}
            aria-label="Message the book assistant"
          />
          <button
            type="button"
            className="btn btn-go btn-icon"
            onClick={() => sendMessage()}
            disabled={!inputMessage.trim() || isLoading || assistantUnavailable}
            aria-label="Send message"
          >
            <Icon name="send" />
          </button>
        </div>
        <p>AI can make mistakes. Check important details.</p>
      </div>
    </section>
  );
}

export default Chat;
