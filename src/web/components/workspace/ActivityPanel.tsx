import type { ActivityItem, ChatMessage } from "../../../shared/domain";
import { CHAT_KIND_LABELS, chatStatusLabel, formatTime, pluralize } from "../../lib/format";

interface Props {
    chat: ChatMessage[];
    activity: ActivityItem[];
}

/**
 * What the bot said in the meeting and what the app did behind the scenes.
 * Collapsed by default: it is for checking, not for following the incident.
 */
export function ActivityPanel({ chat, activity }: Props) {
    const problems = activity.filter((item) => item.level !== "info").length;
    const failedSends = chat.filter((message) => message.status === "failed").length;

    return (
        <details className="panel activity-panel">
            <summary>
                <h2>Chat and activity</h2>
                <span className="muted small">
                    {pluralize(chat.length, "chat message")}, {pluralize(activity.length, "event")}
                </span>
                {problems + failedSends > 0 && (
                    <span className="status status-warn">
                        {pluralize(problems + failedSends, "problem")}
                    </span>
                )}
            </summary>

            <div className="activity-columns">
                <section aria-labelledby="chat-heading">
                    <h3 id="chat-heading">Meeting chat</h3>
                    {chat.length === 0 ? (
                        <p className="empty">No chat messages yet.</p>
                    ) : (
                        <ol className="feed">
                            {newestFirst(chat).map((message) => (
                                <ChatRow key={message.id} message={message} />
                            ))}
                        </ol>
                    )}
                </section>

                <section aria-labelledby="events-heading">
                    <h3 id="events-heading">Events</h3>
                    {activity.length === 0 ? (
                        <p className="empty">No events yet.</p>
                    ) : (
                        <ol className="feed">
                            {newestFirst(activity).map((item) => (
                                <li key={item.id} className={`feed-item level-${item.level}`}>
                                    <span className="feed-meta">
                                        <span className={`status status-level-${item.level}`}>
                                            {item.level}
                                        </span>
                                        <span>{item.source}</span>
                                        <time dateTime={item.createdAt}>
                                            {formatTime(item.createdAt)}
                                        </time>
                                    </span>
                                    <span>{item.message}</span>
                                </li>
                            ))}
                        </ol>
                    )}
                </section>
            </div>
        </details>
    );
}

function ChatRow({ message }: { message: ChatMessage }) {
    const who =
        message.direction === "inbound"
            ? `From ${message.sender ?? "unknown sender"}`
            : `Bot to ${message.recipients ?? "everyone"}`;
    return (
        <li className="feed-item">
            <span className="feed-meta">
                <span>{CHAT_KIND_LABELS[message.kind]}</span>
                <span>{who}</span>
                <time dateTime={message.createdAt}>{formatTime(message.createdAt)}</time>
                <span className={`status status-chat-${message.status}`}>
                    {chatStatusLabel(message)}
                </span>
            </span>
            <span className="chat-text">{message.text}</span>
        </li>
    );
}

function newestFirst<T extends { createdAt: string }>(items: T[]): T[] {
    return [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
