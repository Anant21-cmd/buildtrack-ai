import React, { useState, useRef, useEffect } from 'react';
import {
  Bot,
  X,
  Send,
  User,
  Sparkles,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Wrench,
  RotateCcw,
  Loader2,
  ExternalLink
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useMaterialRequests } from '../../context/MaterialRequestContext';
import { useMaterials } from '../../context/MaterialContext';
import { useTasks } from '../../context/TaskContext';
import { useIssues } from '../../context/IssueContext';
import { useSafety } from '../../context/SafetyContext';
import { useReports } from '../../context/ReportContext';
import { useCompany } from '../../context/CompanyContext';

/**
 * Renders lightweight inline bold (**text**) and bullet formatting safely without HTML injection.
 */
function FormattedMessage({ text }) {
  if (!text) return null;
  const lines = String(text).split('\n');
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      {lines.map((line, i) => {
        const parts = line.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g);
        return (
          <div key={i} style={{ minHeight: line === '' ? '6px' : 'auto' }}>
            {parts.map((part, j) => {
              if (part.startsWith('**') && part.endsWith('**')) {
                return <strong key={j}>{part.slice(2, -2)}</strong>;
              }
              if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
                return <em key={j}>{part.slice(1, -1)}</em>;
              }
              return <span key={j}>{part}</span>;
            })}
          </div>
        );
      })}
    </div>
  );
}

const DEFAULT_PROMPTS = [
  'Run a site health audit',
  'Check low stock materials',
  'Show project budget summary'
];

export default function Chatbot() {
  const { token, currentUser } = useAuth();
  const materialRequestsCtx = useMaterialRequests();
  const materialsCtx = useMaterials();
  const tasksCtx = useTasks();
  const issuesCtx = useIssues();
  const safetyCtx = useSafety();
  const reportsCtx = useReports();
  const companyCtx = useCompany();

  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [suggestedPrompts, setSuggestedPrompts] = useState(DEFAULT_PROMPTS);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [executingId, setExecutingId] = useState(null);
  const messagesEndRef = useRef(null);

  const buildWelcomeMessage = () => ({
    id: `welcome-${Date.now()}`,
    sender: 'bot',
    text: `Hi **${currentUser?.name || 'there'}**! I'm **BuildTrack AI Agent**.\n\nI can inspect your live site data, run health audits, and execute role-authorized actions (with your confirmation) like raising material indents with WhatsApp alerts, creating tasks, or logging reports.`
  });

  // Reset welcome message when user logs in/changes
  useEffect(() => {
    if (currentUser) {
      setMessages([buildWelcomeMessage()]);
    } else {
      setMessages([]);
    }
  }, [currentUser?.id]);

  // Fetch role-specific capabilities & quick prompts when drawer opens
  useEffect(() => {
    if (!isOpen || !token) return;
    fetch('/api/chat/capabilities', {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.suggestedPrompts?.length) {
          setSuggestedPrompts(data.suggestedPrompts);
        }
      })
      .catch(() => {});
  }, [isOpen, token]);

  useEffect(() => {
    if (isOpen) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isOpen, loading]);

  const refreshAppContexts = (scopes = []) => {
    try {
      if (scopes.includes('materialRequests')) materialRequestsCtx?.refreshData?.();
      if (scopes.includes('materials')) materialsCtx?.refreshData?.();
      if (scopes.includes('tasks')) tasksCtx?.fetchTasks?.();
      if (scopes.includes('issues')) issuesCtx?.fetchIssues?.();
      if (scopes.includes('safety')) safetyCtx?.fetchIncidents?.();
      if (scopes.includes('reports')) reportsCtx?.fetchReports?.();
      if (scopes.includes('companies')) companyCtx?.refreshData?.();
    } catch (err) {
      console.error('Context refresh error:', err);
    }
  };

  const sendMessage = async (rawText) => {
    const userMessage = String(rawText || '').trim();
    if (!userMessage || loading) return;

    const userMsgObj = { id: `u-${Date.now()}`, text: userMessage, sender: 'user' };
    const nextMessages = [...messages, userMsgObj];
    setMessages(nextMessages);
    setInput('');
    setLoading(true);

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          message: userMessage,
          history: nextMessages.slice(-8).map((m) => ({ sender: m.sender, text: m.text }))
        })
      });

      const data = await response.json();

      if (response.ok) {
        setMessages((prev) => [
          ...prev,
          {
            id: `b-${Date.now()}`,
            text: data.reply,
            sender: 'bot',
            toolsUsed: data.toolsUsed || [],
            pendingAction: data.pendingAction || null,
            actionStatus: data.pendingAction ? 'PENDING' : null,
            engine: data.engine
          }
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          {
            id: `err-${Date.now()}`,
            text: `Error: ${data.message || data.reply || 'Failed to connect to BuildTrack AI Agent'}`,
            sender: 'bot'
          }
        ]);
      }
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          id: `net-${Date.now()}`,
          text: 'Network Error: Could not reach the AI Agent server.',
          sender: 'bot'
        }
      ]);
    } finally {
      setLoading(false);
    }
  };

  const handleConfirmAction = async (msgId, pendingAction) => {
    if (!pendingAction || executingId) return;
    setExecutingId(msgId);

    try {
      const res = await fetch('/api/chat/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          actionType: pendingAction.actionType,
          payload: pendingAction.payload
        })
      });

      const data = await res.json();

      if (res.ok && data.success) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msgId
              ? {
                  ...m,
                  actionStatus: 'EXECUTED',
                  executionResult: data.message,
                  whatsappLink: data.data?.whatsapp?.mode === 'link' ? data.data.whatsapp.link : null
                }
              : m
          )
        );
        refreshAppContexts(data.refreshScopes || []);
      } else {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msgId
              ? { ...m, actionStatus: 'FAILED', executionError: data.message || 'Execution failed' }
              : m
          )
        );
      }
    } catch {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? { ...m, actionStatus: 'FAILED', executionError: 'Network error while executing action.' }
            : m
        )
      );
    } finally {
      setExecutingId(null);
    }
  };

  const handleCancelAction = (msgId) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId ? { ...m, actionStatus: 'CANCELLED' } : m))
    );
  };

  if (!currentUser) return null;

  return (
    <>
      {/* Floating Action Button */}
      {!isOpen && (
        <button
          onClick={() => setIsOpen(true)}
          title="Open BuildTrack AI Agent"
          style={{
            position: 'fixed',
            bottom: '24px',
            right: '24px',
            height: '56px',
            padding: '0 20px',
            borderRadius: '9999px',
            background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
            color: '#ffffff',
            border: '1px solid rgba(255,255,255,0.12)',
            boxShadow: '0 12px 28px rgba(15, 23, 42, 0.35)',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            zIndex: 9999,
            transition: 'transform 0.2s ease, box-shadow 0.2s ease'
          }}
          onMouseOver={(e) => {
            e.currentTarget.style.transform = 'translateY(-2px) scale(1.03)';
          }}
          onMouseOut={(e) => {
            e.currentTarget.style.transform = 'translateY(0) scale(1)';
          }}
        >
          <span
            style={{
              width: '32px',
              height: '32px',
              borderRadius: '50%',
              backgroundColor: '#ea580c',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}
          >
            <Sparkles size={17} color="#ffffff" />
          </span>
          <span style={{ fontWeight: 700, fontSize: '0.9rem', letterSpacing: '0.01em' }}>
            AI Agent
          </span>
        </button>
      )}

      {/* Agent Panel */}
      {isOpen && (
        <div
          style={{
            position: 'fixed',
            bottom: '20px',
            right: '20px',
            width: 'min(420px, calc(100vw - 24px))',
            height: 'min(620px, calc(100vh - 40px))',
            backgroundColor: '#ffffff',
            borderRadius: '16px',
            boxShadow: '0 24px 48px -12px rgba(15, 23, 42, 0.35)',
            display: 'flex',
            flexDirection: 'column',
            zIndex: 9999,
            overflow: 'hidden',
            border: '1px solid #e2e8f0',
            animation: 'slideUpFade 0.25s ease-out'
          }}
        >
          {/* Header */}
          <div
            style={{
              padding: '14px 16px',
              background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
              color: '#ffffff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              borderBottom: '1px solid #334155'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div
                style={{
                  width: '36px',
                  height: '36px',
                  borderRadius: '10px',
                  backgroundColor: '#ea580c',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                <Bot size={20} color="#ffffff" />
              </div>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700 }}>
                    BuildTrack AI Agent
                  </h3>
                  <span
                    style={{
                      fontSize: '0.65rem',
                      fontWeight: 700,
                      padding: '2px 6px',
                      borderRadius: '9999px',
                      backgroundColor: 'rgba(59, 130, 246, 0.25)',
                      color: '#93c5fd',
                      textTransform: 'uppercase'
                    }}
                  >
                    {currentUser.role?.replace(/_/g, ' ')}
                  </span>
                </div>
                <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                  Live DB Reasoning & Confirmed Actions
                </span>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              <button
                onClick={() => setMessages([buildWelcomeMessage()])}
                title="Reset conversation"
                style={{
                  background: 'rgba(255,255,255,0.08)',
                  border: 'none',
                  color: '#cbd5e1',
                  cursor: 'pointer',
                  padding: '6px',
                  borderRadius: '8px',
                  display: 'flex',
                  alignItems: 'center'
                }}
              >
                <RotateCcw size={16} />
              </button>
              <button
                onClick={() => setIsOpen(false)}
                title="Close"
                style={{
                  background: 'rgba(255,255,255,0.08)',
                  border: 'none',
                  color: '#ffffff',
                  cursor: 'pointer',
                  padding: '6px',
                  borderRadius: '8px',
                  display: 'flex',
                  alignItems: 'center'
                }}
              >
                <X size={18} />
              </button>
            </div>
          </div>

          {/* Suggested Prompts Bar */}
          <div
            style={{
              padding: '8px 12px',
              backgroundColor: '#f8fafc',
              borderBottom: '1px solid #e2e8f0',
              display: 'flex',
              gap: '6px',
              overflowX: 'auto',
              whiteSpace: 'nowrap'
            }}
          >
            {suggestedPrompts.map((prompt, idx) => (
              <button
                key={idx}
                type="button"
                disabled={loading}
                onClick={() => sendMessage(prompt)}
                style={{
                  fontSize: '0.74rem',
                  fontWeight: 600,
                  padding: '5px 10px',
                  borderRadius: '9999px',
                  backgroundColor: '#ffffff',
                  color: '#1e293b',
                  border: '1px solid #cbd5e1',
                  cursor: loading ? 'not-allowed' : 'pointer',
                  flexShrink: 0
                }}
              >
                {prompt}
              </button>
            ))}
          </div>

          {/* Messages Area */}
          <div
            style={{
              flex: 1,
              padding: '14px',
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
              backgroundColor: '#f1f5f9'
            }}
          >
            {messages.map((msg) => (
              <div
                key={msg.id}
                style={{
                  display: 'flex',
                  gap: '8px',
                  alignSelf: msg.sender === 'user' ? 'flex-end' : 'flex-start',
                  flexDirection: msg.sender === 'user' ? 'row-reverse' : 'row',
                  maxWidth: '90%'
                }}
              >
                <div
                  style={{
                    width: '28px',
                    height: '28px',
                    borderRadius: '50%',
                    backgroundColor: msg.sender === 'user' ? '#3b82f6' : '#0f172a',
                    color: '#ffffff',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                    marginTop: '2px'
                  }}
                >
                  {msg.sender === 'user' ? <User size={15} /> : <Bot size={15} />}
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
                  {/* Tools Used Trace */}
                  {msg.toolsUsed && msg.toolsUsed.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                      {msg.toolsUsed.map((tool, tIdx) => (
                        <span
                          key={tIdx}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            fontSize: '0.66rem',
                            fontWeight: 600,
                            padding: '2px 7px',
                            borderRadius: '6px',
                            backgroundColor: '#e2e8f0',
                            color: '#475569'
                          }}
                        >
                          <Wrench size={10} />
                          {tool}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Message Bubble */}
                  <div
                    style={{
                      padding: '10px 13px',
                      borderRadius: '12px',
                      backgroundColor: msg.sender === 'user' ? '#3b82f6' : '#ffffff',
                      color: msg.sender === 'user' ? '#ffffff' : '#0f172a',
                      boxShadow: '0 1px 3px rgba(15, 23, 42, 0.08)',
                      border: msg.sender === 'user' ? 'none' : '1px solid #e2e8f0',
                      fontSize: '0.86rem',
                      lineHeight: 1.45,
                      wordBreak: 'break-word'
                    }}
                  >
                    <FormattedMessage text={msg.text} />
                  </div>

                  {/* Confirmation Card for Write Actions */}
                  {msg.pendingAction && (
                    <div
                      style={{
                        backgroundColor: '#ffffff',
                        border: '1px solid #cbd5e1',
                        borderLeft: '4px solid #ea580c',
                        borderRadius: '10px',
                        padding: '12px',
                        boxShadow: '0 4px 12px rgba(15, 23, 42, 0.08)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px'
                      }}
                    >
                      <div style={{ fontWeight: 700, fontSize: '0.84rem', color: '#0f172a' }}>
                        {msg.pendingAction.title}
                      </div>

                      {msg.pendingAction.warning && (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: '6px',
                            padding: '7px 9px',
                            borderRadius: '6px',
                            backgroundColor: '#fef3c7',
                            color: '#92400e',
                            fontSize: '0.76rem',
                            fontWeight: 600
                          }}
                        >
                          <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                          <span>{msg.pendingAction.warning}</span>
                        </div>
                      )}

                      <div
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '4px',
                          backgroundColor: '#f8fafc',
                          padding: '8px 10px',
                          borderRadius: '8px',
                          fontSize: '0.76rem'
                        }}
                      >
                        {(msg.pendingAction.details || []).map((row, rIdx) => (
                          <div
                            key={rIdx}
                            style={{ display: 'flex', justifyContent: 'space-between', gap: '10px' }}
                          >
                            <span style={{ color: '#64748b', fontWeight: 600 }}>{row.label}:</span>
                            <span style={{ color: '#0f172a', fontWeight: 600, textAlign: 'right' }}>
                              {row.value}
                            </span>
                          </div>
                        ))}
                      </div>

                      {msg.actionStatus === 'PENDING' && (
                        <div style={{ display: 'flex', gap: '8px', marginTop: '2px' }}>
                          <button
                            type="button"
                            disabled={executingId === msg.id}
                            onClick={() => handleConfirmAction(msg.id, msg.pendingAction)}
                            style={{
                              flex: 1,
                              padding: '8px 10px',
                              borderRadius: '8px',
                              backgroundColor: '#10b981',
                              color: '#ffffff',
                              fontWeight: 700,
                              fontSize: '0.78rem',
                              border: 'none',
                              cursor: executingId === msg.id ? 'not-allowed' : 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: '6px'
                            }}
                          >
                            {executingId === msg.id ? (
                              <>
                                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                                Executing...
                              </>
                            ) : (
                              <>
                                <CheckCircle2 size={14} />
                                Confirm & Execute
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={executingId === msg.id}
                            onClick={() => handleCancelAction(msg.id)}
                            style={{
                              padding: '8px 12px',
                              borderRadius: '8px',
                              backgroundColor: '#f1f5f9',
                              color: '#475569',
                              fontWeight: 600,
                              fontSize: '0.78rem',
                              border: '1px solid #cbd5e1',
                              cursor: 'pointer'
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      )}

                      {msg.actionStatus === 'EXECUTED' && (
                        <div
                          style={{
                            padding: '8px 10px',
                            borderRadius: '8px',
                            backgroundColor: '#d1fae5',
                            color: '#065f46',
                            fontSize: '0.78rem',
                            fontWeight: 600,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '6px'
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '6px' }}>
                            <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                            <span>{msg.executionResult}</span>
                          </div>
                          {msg.whatsappLink && (
                            <a
                              href={msg.whatsappLink}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                                color: '#047857',
                                textDecoration: 'underline',
                                fontSize: '0.76rem'
                              }}
                            >
                              Open WhatsApp Message <ExternalLink size={12} />
                            </a>
                          )}
                        </div>
                      )}

                      {msg.actionStatus === 'CANCELLED' && (
                        <div
                          style={{
                            padding: '6px 10px',
                            borderRadius: '8px',
                            backgroundColor: '#f1f5f9',
                            color: '#64748b',
                            fontSize: '0.76rem',
                            fontWeight: 600,
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px'
                          }}
                        >
                          <XCircle size={14} /> Action cancelled by user.
                        </div>
                      )}

                      {msg.actionStatus === 'FAILED' && (
                        <div
                          style={{
                            padding: '7px 10px',
                            borderRadius: '8px',
                            backgroundColor: '#fee2e2',
                            color: '#991b1b',
                            fontSize: '0.76rem',
                            fontWeight: 600
                          }}
                        >
                          Failed: {msg.executionError}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ))}

            {loading && (
              <div style={{ display: 'flex', gap: '8px', alignSelf: 'flex-start' }}>
                <div
                  style={{
                    width: '28px',
                    height: '28px',
                    borderRadius: '50%',
                    backgroundColor: '#0f172a',
                    color: '#ffffff',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}
                >
                  <Bot size={15} />
                </div>
                <div
                  style={{
                    padding: '10px 14px',
                    borderRadius: '12px',
                    backgroundColor: '#ffffff',
                    color: '#64748b',
                    border: '1px solid #e2e8f0',
                    fontSize: '0.84rem',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px'
                  }}
                >
                  <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  <span>Agent analyzing live project data...</span>
                </div>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Input Area */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              sendMessage(input);
            }}
            style={{
              padding: '12px',
              borderTop: '1px solid #e2e8f0',
              backgroundColor: '#ffffff',
              display: 'flex',
              gap: '8px',
              alignItems: 'center'
            }}
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask AI to audit, check stock, or raise an indent..."
              disabled={loading}
              style={{
                flex: 1,
                padding: '10px 14px',
                borderRadius: '9999px',
                border: '1px solid #cbd5e1',
                outline: 'none',
                backgroundColor: '#f8fafc',
                color: '#0f172a',
                fontSize: '0.86rem'
              }}
            />
            <button
              type="submit"
              disabled={!input.trim() || loading}
              style={{
                backgroundColor: input.trim() && !loading ? '#ea580c' : '#cbd5e1',
                border: 'none',
                width: '40px',
                height: '40px',
                borderRadius: '50%',
                color: '#ffffff',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: input.trim() && !loading ? 'pointer' : 'not-allowed',
                flexShrink: 0,
                transition: 'background-color 0.2s'
              }}
            >
              <Send size={17} style={{ marginLeft: '1px' }} />
            </button>
          </form>
        </div>
      )}
    </>
  );
}
