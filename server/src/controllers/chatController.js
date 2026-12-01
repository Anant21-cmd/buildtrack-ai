const aiAgentService = require('../services/aiAgentService');

/**
 * POST /api/chat
 * Runs the BuildTrack AI Agent (Gemini + Local Agentic Fallback) with live DB tools.
 */
exports.chat = async (req, res) => {
  try {
    const { message, history } = req.body;

    if (!message || !String(message).trim()) {
      return res.status(400).json({ reply: 'Please provide a message.' });
    }

    const result = await aiAgentService.runAgent(String(message).trim(), history || [], req.user);
    return res.status(200).json(result);
  } catch (error) {
    console.error('AI Agent Chat Error:', error);
    return res.status(500).json({
      reply: 'Sorry, the BuildTrack AI Agent encountered an error. Please try again.'
    });
  }
};

/**
 * POST /api/chat/execute
 * Executes a previously proposed & role-verified AI Agent action after user confirmation.
 */
exports.executeAction = async (req, res) => {
  try {
    const { actionType, payload } = req.body;

    if (!actionType || !payload) {
      return res.status(400).json({ success: false, message: 'Missing actionType or payload.' });
    }

    const result = await aiAgentService.executeConfirmedAction(actionType, payload, req.user);
    return res.status(200).json(result);
  } catch (error) {
    console.error('AI Agent Execute Error:', error);
    const statusCode = error.message.includes('Permission denied') || error.message.includes('Unauthorized')
      ? 403
      : error.message.includes('Insufficient warehouse stock') || error.message.includes('not found')
        ? 400
        : 500;
    return res.status(statusCode).json({
      success: false,
      message: error.message || 'Failed to execute AI action.'
    });
  }
};

/**
 * GET /api/chat/capabilities
 * Returns role-specific quick actions and AI permissions for the authenticated user.
 */
exports.getCapabilities = (req, res) => {
  const role = req.user?.role || 'COMPANY_ADMIN';
  const permissions = Object.entries(aiAgentService.ACTION_PERMISSIONS)
    .filter(([, roles]) => roles.includes(role))
    .map(([action]) => action);

  const suggestedPromptsByRole = {
    SUPER_ADMIN: [
      'Run a platform & site health audit',
      'Show pending company approvals',
      'What is the total project budget summary?',
      'Show latest construction market prices'
    ],
    COMPANY_ADMIN: [
      'Run a site health & budget audit',
      'Check low stock warehouse materials',
      'Show pending material requests',
      'Show today worker attendance summary'
    ],
    SITE_ENGINEER: [
      'Run a site health audit',
      'Request 50 bags Cement',
      'Show my open tasks and safety hazards',
      'Check warehouse material stock'
    ],
    STORE_MANAGER: [
      'Show pending material requests',
      'Check low stock materials',
      'Show latest cement & steel market prices',
      'Run inventory health audit'
    ],
    CONTRACTOR: [
      'Show today worker attendance summary',
      'Show active project tasks and open issues',
      'Run a site health audit'
    ],
    CLIENT: [
      'What is my project budget & progress?',
      'Show active tasks and issues',
      'Run a project health summary'
    ]
  };

  return res.status(200).json({
    role,
    allowedActions: permissions,
    suggestedPrompts: suggestedPromptsByRole[role] || suggestedPromptsByRole.COMPANY_ADMIN
  });
};
