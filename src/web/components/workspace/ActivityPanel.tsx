import { useState, type KeyboardEvent } from "react";
import type { ActivityItem, ChatMessage } from "../../../shared/domain";
import { CHAT_KIND_LABELS, chatStatusLabel, formatTime, pluralize } from "../../lib/format";
import { Avatar } from "../Avatar";
import { BrandMark } from "../Icon";

interface Props {
    chat: ChatMessage[];
    activity: ActivityItem[];
}

type Tab = "chat" | "activity";
const TABS: readonly Tab[] = ["chat", "activity"];

/**
 * What the bot said in the meeting and what the app did behind the scenes.
 * It sits below the working columns: it is for checking, not for following
 * the incident.
 */
export function ActivityPanel({ chat, activity }: Props) {
    const [tab, setTab] = useState<Tab>("chat");
    const problems = activity.filter((item) => item.level !== "info").length;
    const failedSends = chat.filter((message) => message.status === "failed").length;

    // Arrow keys move between tabs, as in any tab list.
    function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
        event.preventDefault();
        const next = TABS[(TABS.indexOf(tab) + 1) % TABS.length];
        setTab(next);
        document.getElementById(`tab-${next}`)?.focus();
    }

    return (
        <section className="panel activity-panel" aria-labelledby="activity-heading">
            <div className="panel-heading">
                <h2 id="activity-heading">Chat and activity</h2>
                <span className="panel-count">
                    {pluralize(chat.length, "chat message")}, {pluralize(activity.length, "event")}
                </span>
                {problems + failedSends > 0 && (
                    <span className="status status-warn">
                        {pluralize(problems + failedSends, "problem")}
                    </span>
                )}
            </div>

            <div
                className="tabs"
                role="tablist"
                aria-label="Chat and activity"
                onKeyDown={onKeyDown}
            >
                <TabButton id="chat" current={tab} onSelect={setTab} count={chat.length}>
                    Meeting chat
                </TabButton>
                <TabButton id="activity" current={tab} onSelect={setTab} count={activity.length}>
                    Activity
                </TabButton>
            </div>

            <div
                id="tabpanel-chat"
                role="tabpanel"
                aria-labelledby="tab-chat"
                hidden={tab !== "chat"}
                className="tabpanel"
            >
                {chat.length === 0 ? (
                    <p className="empty">No chat messages yet.</p>
                ) : (
                    <ol className="chat-feed">
                        {newestFirst(chat).map((message) => (
                            <ChatRow key={message.id} message={message} />
                        ))}
                    </ol>
                )}
            </div>

            <div
                id="tabpanel-activity"
                role="tabpanel"
                aria-labelledby="tab-activity"
                hidden={tab !== "activity"}
                className="tabpanel"
            >
                {activity.length === 0 ? (
                    <p className="empty">No events yet.</p>
                ) : (
                    <ol className="event-feed">
                        {newestFirst(activity).map((item) => (
                            <li key={item.id} className={`event level-${item.level}`}>
                                <time dateTime={item.createdAt}>{formatTime(item.createdAt)}</time>
                                <span className={`status status-level-${item.level}`}>
                                    {item.level}
                                </span>
                                <span className="event-source">{item.source}</span>
                                <span className="event-message">{item.message}</span>
                            </li>
                        ))}
                    </ol>
                )}
            </div>
        </section>
    );
}

function TabButton({
    id,
    current,
    onSelect,
    count,
    children,
}: {
    id: Tab;
    current: Tab;
    onSelect: (tab: Tab) => void;
    count: number;
    children: string;
}) {
    const selected = id === current;
    return (
        <button
            type="button"
            role="tab"
            id={`tab-${id}`}
            aria-selected={selected}
            aria-controls={`tabpanel-${id}`}
            tabIndex={selected ? 0 : -1}
            className="tab"
            onClick={() => onSelect(id)}
        >
            {children}
            <span className="tab-count">{count}</span>
        </button>
    );
}

function ChatRow({ message }: { message: ChatMessage }) {
    const outbound = message.direction === "outbound";
    const who = outbound
        ? `Bot to ${message.recipients ?? "everyone"}`
        : `From ${message.sender ?? "unknown sender"}`;
    return (
        <li className={`chat-row ${outbound ? "is-outbound" : "is-inbound"}`}>
            {outbound ? (
                <span className="avatar avatar-md avatar-bot" aria-hidden="true">
                    <BrandMark size={16} />
                </span>
            ) : (
                <Avatar name={message.sender ?? "?"} />
            )}
            <div className="chat-body">
                <span className="chat-meta">
                    <span className="chat-kind">{CHAT_KIND_LABELS[message.kind]}</span>
                    <span>{who}</span>
                    <time dateTime={message.createdAt}>{formatTime(message.createdAt)}</time>
                </span>
                <span className="bubble">{message.text}</span>
                <span className={`status status-chat-${message.status}`}>
                    {chatStatusLabel(message)}
                </span>
            </div>
        </li>
    );
}

function newestFirst<T extends { createdAt: string }>(items: T[]): T[] {
    return [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
