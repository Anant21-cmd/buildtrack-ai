const { GoogleGenerativeAI, SchemaType } = require('@google/generative-ai');
const prisma = require('../config/prisma');
const whatsappService = require('./whatsappService');

const ACTION_PERMISSIONS = {
  create_material_request: ['SUPER_ADMIN', 'COMPANY_ADMIN', 'SITE_ENGINEER', 'STORE_MANAGER'],
  update_material_request_status: ['SUPER_ADMIN', 'COMPANY_ADMIN', 'STORE_MANAGER'],
  create_task: ['SUPER_ADMIN', 'COMPANY_ADMIN', 'SITE_ENGINEER'],
  report_issue: ['SUPER_ADMIN', 'COMPANY_ADMIN', 'SITE_ENGINEER', 'CONTRACTOR'],
  log_safety_report: ['SUPER_ADMIN', 'COMPANY_ADMIN', 'SITE_ENGINEER', 'CONTRACTOR'],
  create_daily_report: ['SUPER_ADMIN', 'COMPANY_ADMIN', 'SITE_ENGINEER'],
  approve_or_reject_company: ['SUPER_ADMIN']
};

const invalidGeminiKeys = new Set();

/**
 * Formats an amount in Indian Rupees (INR).
 */
function formatINR(amount) {
  return `₹${Math.round(Number(amount) || 0).toLocaleString('en-IN')}`;
}

/**
 * Checks whether a role is authorized to execute an action type.
 */
function hasActionPermission(role, actionType) {
  const allowed = ACTION_PERMISSIONS[actionType];
  return Array.isArray(allowed) && allowed.includes(role);
}

/**
 * Builds the project filter respecting role & company tenancy.
 */
function buildProjectWhere(user) {
  if (user.role === 'SUPER_ADMIN') return {};
  const where = { companyId: user.companyId || '__none__' };
  if (user.role === 'CLIENT') {
    where.client = user.name;
  }
  return where;
}

/**
 * Fuzzy matches an item by partial name or exact id from a list.
 */
function fuzzyFind(items, query, key = 'name') {
  if (!items || items.length === 0) return null;
  if (!query) return items.length === 1 ? items[0] : null;
  const q = String(query).trim().toLowerCase();
  return (
    items.find((i) => i.id === query) ||
    items.find((i) => String(i[key] || '').toLowerCase() === q) ||
    items.find((i) => String(i[key] || '').toLowerCase().includes(q)) ||
    items.find((i) => q.includes(String(i[key] || '').toLowerCase())) ||
    null
  );
}

/**
 * Records an immutable audit trail entry for AI-assisted actions.
 */
async function logAgentAudit(user, action, entity, entityId, newValue, reason, projectId = null) {
  try {
    await prisma.auditLog.create({
      data: {
        actorName: `${user.name} (via BuildTrack AI)`,
        actorRole: user.role,
        action,
        entity,
        entityId,
        newValue: typeof newValue === 'string' ? newValue : JSON.stringify(newValue),
        reason: reason || 'Confirmed via BuildTrack AI Agent',
        projectId
      }
    });
  } catch (err) {
    console.error('[AI Agent] Audit log error:', err.message);
  }
}

/* ============================================================================
 * READ TOOLS
 * ========================================================================== */

async function toolGetProjectsSummary(user, args = {}) {
  const where = buildProjectWhere(user);
  if (args.statusFilter) {
    where.status = String(args.statusFilter).toUpperCase();
  }
  const projects = await prisma.project.findMany({
    where,
    select: {
      id: true,
      name: true,
      code: true,
      client: true,
      location: true,
      budget: true,
      spent: true,
      progress: true,
      status: true
    },
    orderBy: { createdAt: 'desc' }
  });

  const totalBudget = projects.reduce((sum, p) => sum + (p.budget || 0), 0);
  const totalSpent = projects.reduce((sum, p) => sum + (p.spent || 0), 0);

  return {
    count: projects.length,
    totalBudgetFormatted: formatINR(totalBudget),
    totalSpentFormatted: formatINR(totalSpent),
    remainingBudgetFormatted: formatINR(totalBudget - totalSpent),
    projects: projects.map((p) => ({
      ...p,
      budgetFormatted: formatINR(p.budget),
      spentFormatted: formatINR(p.spent)
    }))
  };
}

async function toolGetMaterialsInventory(user, args = {}) {
  const where = user.role === 'SUPER_ADMIN' ? {} : { companyId: user.companyId || '__none__' };
  const materials = await prisma.material.findMany({
    where,
    orderBy: { name: 'asc' }
  });

  let filtered = materials.map((m) => ({
    id: m.id,
    name: m.name,
    category: m.category,
    unit: m.unit,
    stock: m.stock,
    minThreshold: m.minThreshold,
    isLowStock: m.stock <= (m.minThreshold || 0)
  }));

  if (args.search) {
    const q = String(args.search).toLowerCase();
    filtered = filtered.filter(
      (m) => m.name.toLowerCase().includes(q) || m.category.toLowerCase().includes(q)
    );
  }
  if (args.lowStockOnly) {
    filtered = filtered.filter((m) => m.isLowStock);
  }

  return {
    totalMaterials: materials.length,
    lowStockCount: materials.filter((m) => m.stock <= (m.minThreshold || 0)).length,
    items: filtered.slice(0, 25)
  };
}

async function toolGetMaterialRequests(user, args = {}) {
  const projectWhere = buildProjectWhere(user);
  const projects = await prisma.project.findMany({ where: projectWhere, select: { id: true } });
  const projectIds = projects.map((p) => p.id);

  const reqWhere = user.role === 'SUPER_ADMIN' ? {} : { projectId: { in: projectIds } };
  if (args.statusFilter) {
    reqWhere.status = args.statusFilter;
  }

  const requests = await prisma.materialRequest.findMany({
    where: reqWhere,
    include: {
      project: { select: { name: true } },
      material: { select: { name: true, unit: true } }
    },
    orderBy: { requestDate: 'desc' },
    take: 20
  });

  return {
    count: requests.length,
    pendingCount: requests.filter((r) => r.status.toLowerCase() === 'pending').length,
    excessCount: requests.filter((r) => r.isExcess).length,
    requests: requests.map((r) => ({
      id: r.id,
      project: r.project?.name,
      material: r.material?.name,
      qty: r.qty,
      unit: r.material?.unit,
      status: r.status,
      priority: r.priority,
      isExcess: r.isExcess,
      requestedBy: r.requestedBy,
      waStatus: r.waStatus || 'not_sent',
      requestDate: r.requestDate
    }))
  };
}

async function toolGetTasksAndIssues(user, args = {}) {
  const projectWhere = buildProjectWhere(user);
  const projects = await prisma.project.findMany({ where: projectWhere, select: { id: true, name: true } });
  let projectIds = projects.map((p) => p.id);

  if (args.projectName) {
    const matched = fuzzyFind(projects, args.projectName);
    if (matched) projectIds = [matched.id];
  }

  const [tasks, issues, safetyReports] = await Promise.all([
    prisma.task.findMany({
      where: { projectId: { in: projectIds } },
      include: { project: { select: { name: true } } },
      take: 20
    }),
    prisma.issue.findMany({
      where: { projectId: { in: projectIds } },
      include: { project: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 15
    }),
    prisma.safetyReport.findMany({
      where: { projectId: { in: projectIds } },
      include: { project: { select: { name: true } } },
      orderBy: { reportDate: 'desc' },
      take: 15
    })
  ]);

  return {
    taskSummary: {
      total: tasks.length,
      pending: tasks.filter((t) => t.status !== 'Completed').length,
      completed: tasks.filter((t) => t.status === 'Completed').length
    },
    tasks: tasks.slice(0, 10).map((t) => ({
      id: t.id,
      title: t.title,
      project: t.project?.name,
      status: t.status,
      priority: t.priority,
      progressPct: t.progressPct
    })),
    openIssues: issues
      .filter((i) => i.status !== 'Resolved' && i.status !== 'Closed')
      .map((i) => ({
        id: i.id,
        title: i.title,
        severity: i.severity,
        status: i.status,
        project: i.project?.name
      })),
    openSafetyHazards: safetyReports
      .filter((s) => s.status !== 'Resolved' && s.status !== 'Closed')
      .map((s) => ({
        id: s.id,
        description: s.description,
        severity: s.severity,
        location: s.location,
        project: s.project?.name
      }))
  };
}

async function toolGetWorkforceAttendance(user) {
  const where = user.role === 'SUPER_ADMIN' ? {} : { companyId: user.companyId || '__none__' };
  if (user.role === 'CONTRACTOR') {
    where.contractorId = user.id;
  }

  const workers = await prisma.worker.findMany({
    where,
    select: { id: true, name: true, trade: true, status: true, projectId: true }
  });

  const today = new Date().toISOString().split('T')[0];
  const workerIds = workers.map((w) => w.id);
  const todayLogs = await prisma.attendance.findMany({
    where: {
      workerId: { in: workerIds },
      date: today
    }
  });

  const tradeBreakdown = workers.reduce((acc, w) => {
    acc[w.trade] = (acc[w.trade] || 0) + 1;
    return acc;
  }, {});

  return {
    totalWorkers: workers.length,
    activeWorkers: workers.filter((w) => w.status === 'Active' || w.status === 'ACTIVE').length,
    tradeBreakdown,
    todayDate: today,
    checkedInToday: todayLogs.length,
    verifiedToday: todayLogs.filter((l) => l.verificationStatus === 'Verified').length
  };
}

async function toolGetMarketPrices(user, args = {}) {
  const where = {};
  if (args.city) where.city = args.city;

  const prices = await prisma.materialMarketPrice.findMany({
    where,
    orderBy: { materialName: 'asc' }
  });

  let filtered = prices;
  if (args.materialName) {
    const q = String(args.materialName).toLowerCase();
    filtered = prices.filter((p) => p.materialName.toLowerCase().includes(q));
  }

  return {
    count: filtered.length,
    prices: filtered.slice(0, 15).map((p) => ({
      material: p.materialName,
      brand: p.brand,
      unit: p.unit,
      priceFormatted: formatINR(p.price),
      city: p.city,
      source: p.sourceName
    }))
  };
}

async function toolGetPlatformGovernance(user) {
  if (user.role !== 'SUPER_ADMIN') {
    return { error: 'Platform governance data is restricted to Super Admin accounts.' };
  }

  const [companies, totalUsers, totalProjects] = await Promise.all([
    prisma.company.findMany({ orderBy: { registeredAt: 'desc' } }),
    prisma.user.count(),
    prisma.project.count()
  ]);

  const pending = companies.filter((c) => c.status === 'PENDING');
  return {
    totalCompanies: companies.length,
    approvedCompanies: companies.filter((c) => c.status === 'APPROVED').length,
    pendingCount: pending.length,
    rejectedCount: companies.filter((c) => c.status === 'REJECTED').length,
    totalUsers,
    totalProjects,
    pendingCompanies: pending.map((c) => ({
      id: c.id,
      name: c.name,
      regNumber: c.regNumber,
      ownerName: c.ownerName,
      email: c.email,
      registeredAt: c.registeredAt
    }))
  };
}

async function toolRunSiteHealthAudit(user) {
  const [projectsRes, materialsRes, requestsRes, tasksIssuesRes] = await Promise.all([
    toolGetProjectsSummary(user),
    toolGetMaterialsInventory(user, { lowStockOnly: true }),
    toolGetMaterialRequests(user, {}),
    toolGetTasksAndIssues(user, {})
  ]);

  const alerts = [];

  for (const p of projectsRes.projects) {
    if (p.budget > 0 && p.spent / p.budget >= 0.85) {
      alerts.push({
        type: 'BUDGET_RISK',
        severity: p.spent > p.budget ? 'High' : 'Medium',
        message: `${p.name} has used ${Math.round((p.spent / p.budget) * 100)}% of its ${p.budgetFormatted} budget.`
      });
    }
  }

  if (materialsRes.lowStockCount > 0) {
    alerts.push({
      type: 'LOW_STOCK',
      severity: 'High',
      message: `${materialsRes.lowStockCount} material(s) at or below safety threshold: ${materialsRes.items
        .slice(0, 3)
        .map((m) => `${m.name} (${m.stock} ${m.unit})`)
        .join(', ')}.`
    });
  }

  if (requestsRes.pendingCount > 0) {
    alerts.push({
      type: 'PENDING_INDENTS',
      severity: 'Medium',
      message: `${requestsRes.pendingCount} material request(s) awaiting review${requestsRes.excessCount > 0 ? ` (${requestsRes.excessCount} over-quota)` : ''}.`
    });
  }

  if (tasksIssuesRes.openSafetyHazards.length > 0) {
    alerts.push({
      type: 'SAFETY_HAZARD',
      severity: 'High',
      message: `${tasksIssuesRes.openSafetyHazards.length} open safety hazard(s) reported across active sites.`
    });
  }

  if (tasksIssuesRes.openIssues.length > 0) {
    alerts.push({
      type: 'OPEN_ISSUES',
      severity: 'Medium',
      message: `${tasksIssuesRes.openIssues.length} open site issue(s) unresolved.`
    });
  }

  let governance = null;
  if (user.role === 'SUPER_ADMIN') {
    governance = await toolGetPlatformGovernance(user);
    if (governance.pendingCount > 0) {
      alerts.push({
        type: 'PENDING_COMPANIES',
        severity: 'Medium',
        message: `${governance.pendingCount} new company registration(s) awaiting verification.`
      });
    }
  }

  return {
    alertCount: alerts.length,
    alerts,
    summary: {
      projectsCount: projectsRes.count,
      lowStockCount: materialsRes.lowStockCount,
      pendingIndents: requestsRes.pendingCount,
      pendingTasks: tasksIssuesRes.taskSummary.pending,
      openIssues: tasksIssuesRes.openIssues.length,
      openSafetyHazards: tasksIssuesRes.openSafetyHazards.length,
      ...(governance ? { pendingCompanies: governance.pendingCount } : {})
    }
  };
}

/* ============================================================================
 * WRITE ACTION PROPOSAL (CONFIRMATION-GATED)
 * ========================================================================== */

async function proposeAction(actionType, args, user) {
  if (!hasActionPermission(user.role, actionType)) {
    return {
      error: `Your role (${user.role}) does not have permission to execute '${actionType}'. Allowed roles: ${(ACTION_PERMISSIONS[actionType] || []).join(', ')}.`
    };
  }

  if (actionType === 'create_material_request') {
    const projects = await prisma.project.findMany({ where: buildProjectWhere(user) });
    const materials = await prisma.material.findMany({
      where: user.role === 'SUPER_ADMIN' ? {} : { companyId: user.companyId || '__none__' }
    });

    const project = fuzzyFind(projects, args.projectName || args.projectId);
    const material = fuzzyFind(materials, args.materialName || args.materialId);
    const qty = parseFloat(args.qty);

    if (!project) {
      return {
        needsClarification: true,
        message: `Which project is this request for? Available projects: ${projects.map((p) => p.name).join(', ') || 'None'}.`
      };
    }
    if (!material) {
      return {
        needsClarification: true,
        message: `Which material do you want to request? Available inventory: ${materials.map((m) => m.name).join(', ') || 'None'}.`
      };
    }
    if (!qty || qty <= 0) {
      return {
        needsClarification: true,
        message: `How many ${material.unit} of ${material.name} would you like to request for ${project.name}?`
      };
    }

    const allocation = await prisma.projectMaterialAllocation.findUnique({
      where: { projectId_materialId: { projectId: project.id, materialId: material.id } }
    });
    const approvedQuota = allocation ? allocation.allocatedQty : 500;
    const previouslyIssued = allocation ? allocation.issuedQty : 0;
    const remainingQuota = Math.max(0, approvedQuota - previouslyIssued);
    const isExcess = qty > remainingQuota;
    const excessQty = isExcess ? qty - remainingQuota : 0;
    const priority = args.priority || 'Medium';
    const purpose = args.purpose || 'Site Requirement (Raised via AI Agent)';
    const recipientPhone = args.recipientPhone
      ? whatsappService.formatPhoneNumber(args.recipientPhone)
      : (process.env.TEST_WHATSAPP_PHONE || '916382069963');

    return {
      pendingAction: {
        actionType: 'create_material_request',
        title: 'Confirm Material Requisition & WhatsApp Alert',
        summary: `Raise indent for ${qty} ${material.unit} of ${material.name} at ${project.name}.`,
        warning: isExcess
          ? `Over-Quota Warning: Requests ${qty} ${material.unit}, exceeding remaining quota (${remainingQuota} ${material.unit}) by +${excessQty} ${material.unit}.`
          : null,
        details: [
          { label: 'Project Site', value: project.name },
          { label: 'Material', value: `${qty} ${material.unit} ${material.name}` },
          { label: 'Warehouse Stock', value: `${material.stock} ${material.unit}` },
          { label: 'Remaining Quota', value: `${remainingQuota} ${material.unit} (of ${approvedQuota})` },
          { label: 'Priority / Purpose', value: `${priority} — ${purpose}` },
          { label: 'Store Manager WhatsApp', value: `+${recipientPhone}` }
        ],
        payload: {
          projectId: project.id,
          projectName: project.name,
          materialId: material.id,
          materialName: material.name,
          unit: material.unit,
          qty,
          priority,
          purpose,
          recipientPhone,
          isExcess,
          excessQty,
          approvedQuota,
          previouslyIssued
        }
      }
    };
  }

  if (actionType === 'update_material_request_status') {
    const projectWhere = buildProjectWhere(user);
    const projects = await prisma.project.findMany({ where: projectWhere, select: { id: true } });
    const reqWhere = user.role === 'SUPER_ADMIN' ? {} : { projectId: { in: projects.map((p) => p.id) } };
    const requests = await prisma.materialRequest.findMany({
      where: reqWhere,
      include: { project: true, material: true },
      orderBy: { requestDate: 'desc' },
      take: 25
    });

    let target = args.requestId ? requests.find((r) => r.id === args.requestId || r.id.endsWith(args.requestId)) : null;
    if (!target && args.materialName) {
      target = requests.find(
        (r) =>
          r.status.toLowerCase() === 'pending' &&
          r.material?.name?.toLowerCase().includes(String(args.materialName).toLowerCase())
      );
    }
    if (!target) {
      const pendingList = requests.filter((r) => r.status.toLowerCase() === 'pending');
      if (pendingList.length === 1) target = pendingList[0];
    }

    if (!target) {
      return {
        needsClarification: true,
        message: 'Could not identify a unique material request. Please specify the material name or check Material Requests.'
      };
    }

    const nextStatus = args.status || 'Approved';
    return {
      pendingAction: {
        actionType: 'update_material_request_status',
        title: `Confirm Requisition ${nextStatus}`,
        summary: `Set ${target.material?.name} (${target.qty} ${target.material?.unit}) for ${target.project?.name} to "${nextStatus}".`,
        warning:
          nextStatus === 'Issued' && target.material && target.material.stock < target.qty
            ? `Stock Alert: Warehouse has ${target.material.stock} ${target.material.unit}, less than ${target.qty}.`
            : null,
        details: [
          { label: 'Indent ID', value: `#${target.id.slice(-6).toUpperCase()}` },
          { label: 'Project', value: target.project?.name },
          { label: 'Material Qty', value: `${target.qty} ${target.material?.unit} ${target.material?.name}` },
          { label: 'Current -> New Status', value: `${target.status} → ${nextStatus}` },
          { label: 'Remarks', value: args.remarks || `Processed by ${user.name} via AI Agent` }
        ],
        payload: {
          requestId: target.id,
          status: nextStatus,
          remarks: args.remarks || `Processed by ${user.name} via AI Agent`
        }
      }
    };
  }

  if (actionType === 'create_task') {
    const projects = await prisma.project.findMany({ where: buildProjectWhere(user) });
    const project = fuzzyFind(projects, args.projectName || args.projectId);
    if (!project) {
      return {
        needsClarification: true,
        message: `Which project should this task belong to? Available projects: ${projects.map((p) => p.name).join(', ') || 'None'}.`
      };
    }
    if (!args.title) {
      return { needsClarification: true, message: 'What is the title of the task you want to create?' };
    }

    const priority = args.priority || 'Medium';
    return {
      pendingAction: {
        actionType: 'create_task',
        title: 'Confirm New Project Task',
        summary: `Create task "${args.title}" under ${project.name}.`,
        details: [
          { label: 'Project', value: project.name },
          { label: 'Task Title', value: args.title },
          { label: 'Priority', value: priority },
          { label: 'Due Date', value: args.dueDate || 'Not set' }
        ],
        payload: {
          projectId: project.id,
          title: args.title,
          priority,
          dueDate: args.dueDate || null
        }
      }
    };
  }

  if (actionType === 'report_issue') {
    const projects = await prisma.project.findMany({ where: buildProjectWhere(user) });
    const project = fuzzyFind(projects, args.projectName || args.projectId);
    if (!project) {
      return {
        needsClarification: true,
        message: `Which project is this issue on? Available: ${projects.map((p) => p.name).join(', ') || 'None'}.`
      };
    }
    if (!args.title && !args.description) {
      return { needsClarification: true, message: 'Please describe the issue you want to log.' };
    }

    const title = args.title || String(args.description).slice(0, 60);
    const description = args.description || args.title;
    const category = args.category || 'Site Operations';
    const severity = args.severity || 'Medium';

    return {
      pendingAction: {
        actionType: 'report_issue',
        title: 'Confirm Site Issue Log',
        summary: `Log ${severity} severity issue "${title}" at ${project.name}.`,
        details: [
          { label: 'Project', value: project.name },
          { label: 'Issue Title', value: title },
          { label: 'Category / Severity', value: `${category} / ${severity}` },
          { label: 'Description', value: description }
        ],
        payload: {
          projectId: project.id,
          title,
          category,
          severity,
          description
        }
      }
    };
  }

  if (actionType === 'log_safety_report') {
    const projects = await prisma.project.findMany({ where: buildProjectWhere(user) });
    const project = fuzzyFind(projects, args.projectName || args.projectId);
    if (!project) {
      return {
        needsClarification: true,
        message: `Which project is this safety report for? Available: ${projects.map((p) => p.name).join(', ') || 'None'}.`
      };
    }
    if (!args.description) {
      return { needsClarification: true, message: 'Please describe the safety hazard or observation.' };
    }

    const severity = args.severity || 'High';
    return {
      pendingAction: {
        actionType: 'log_safety_report',
        title: 'Confirm Safety Hazard Report',
        summary: `Log ${severity} safety report on ${project.name}.`,
        details: [
          { label: 'Project', value: project.name },
          { label: 'Severity', value: severity },
          { label: 'Location', value: args.location || 'General Site' },
          { label: 'Description', value: args.description }
        ],
        payload: {
          projectId: project.id,
          severity,
          location: args.location || 'Site Zone',
          description: args.description,
          correctiveAction: args.correctiveAction || null
        }
      }
    };
  }

  if (actionType === 'create_daily_report') {
    const projects = await prisma.project.findMany({ where: buildProjectWhere(user) });
    const project = fuzzyFind(projects, args.projectName || args.projectId);
    if (!project) {
      return {
        needsClarification: true,
        message: `Which project is this daily site report for? Available: ${projects.map((p) => p.name).join(', ') || 'None'}.`
      };
    }
    if (!args.workDescription) {
      return { needsClarification: true, message: 'Please summarize today\'s completed site work for the daily report.' };
    }

    const progressPct = parseFloat(args.progressPct) || project.progress || 0;
    const manpowerCount = parseInt(args.manpowerCount, 10) || 0;
    return {
      pendingAction: {
        actionType: 'create_daily_report',
        title: 'Confirm Daily Site Report (DSR)',
        summary: `Submit DSR for ${project.name} (${manpowerCount} workers, ${progressPct}% progress).`,
        details: [
          { label: 'Project', value: project.name },
          { label: 'Work Summary', value: args.workDescription },
          { label: 'Progress % / Manpower', value: `${progressPct}% / ${manpowerCount} workers` },
          { label: 'Remarks', value: args.remarks || 'Logged via BuildTrack AI' }
        ],
        payload: {
          projectId: project.id,
          workDescription: args.workDescription,
          progressPct,
          manpowerCount,
          remarks: args.remarks || null
        }
      }
    };
  }

  if (actionType === 'approve_or_reject_company') {
    const pendingCompanies = await prisma.company.findMany({ where: { status: 'PENDING' } });
    const target = fuzzyFind(pendingCompanies, args.companyName || args.companyId);
    if (!target) {
      return {
        needsClarification: true,
        message:
          pendingCompanies.length === 0
            ? 'There are currently no pending company registrations.'
            : `Which pending company should be updated? Pending: ${pendingCompanies.map((c) => `${c.name} (${c.ownerName})`).join(', ')}.`
      };
    }
    const decision = String(args.decision || 'APPROVED').toUpperCase() === 'REJECTED' ? 'REJECTED' : 'APPROVED';
    return {
      pendingAction: {
        actionType: 'approve_or_reject_company',
        title: `Confirm Company ${decision === 'APPROVED' ? 'Approval' : 'Rejection'}`,
        summary: `${decision === 'APPROVED' ? 'Approve' : 'Reject'} "${target.name}" (Admin: ${target.ownerName}).`,
        details: [
          { label: 'Company Name', value: target.name },
          { label: 'Owner / Email', value: `${target.ownerName} (${target.email})` },
          { label: 'Registration No', value: target.regNumber },
          { label: 'Decision', value: decision }
        ],
        payload: {
          companyId: target.id,
          companyName: target.name,
          decision,
          rejectionReason: args.rejectionReason || (decision === 'REJECTED' ? 'Rejected by Super Admin via AI Agent' : null)
        }
      }
    };
  }

  return { error: `Unknown action type: ${actionType}` };
}

/* ============================================================================
 * CONFIRMED ACTION EXECUTOR (POST /api/chat/execute)
 * ========================================================================== */

async function executeConfirmedAction(actionType, payload, rawUser) {
  const user = await prisma.user.findUnique({
    where: { id: rawUser.id },
    select: { id: true, name: true, email: true, role: true, companyId: true }
  });
  if (!user) throw new Error('User not found');

  if (!hasActionPermission(user.role, actionType)) {
    throw new Error(`Permission denied for role ${user.role} to perform ${actionType}`);
  }

  if (actionType === 'create_material_request') {
    const project = await prisma.project.findUnique({ where: { id: payload.projectId } });
    const material = await prisma.material.findUnique({ where: { id: payload.materialId } });
    if (!project || !material) throw new Error('Project or Material not found');
    if (user.role !== 'SUPER_ADMIN' && project.companyId !== user.companyId) {
      throw new Error('Unauthorized company access');
    }

    const record = await prisma.$transaction(async (tx) => {
      const created = await tx.materialRequest.create({
        data: {
          projectId: project.id,
          materialId: material.id,
          qty: parseFloat(payload.qty) || 0,
          reason: payload.purpose || 'Site Requirement (AI Agent)',
          priority: payload.priority || 'Medium',
          requestedBy: user.name,
          status: 'Pending',
          isExcess: !!payload.isExcess,
          excessQty: parseFloat(payload.excessQty) || 0,
          approvedQuota: parseFloat(payload.approvedQuota) || 500,
          previouslyIssued: parseFloat(payload.previouslyIssued) || 0
        },
        include: { project: true, material: true }
      });

      await tx.materialRequestHistory.create({
        data: {
          requestId: created.id,
          status: 'Pending',
          changedById: user.id,
          remarks: 'Created via BuildTrack AI Agent'
        }
      });

      return created;
    });

    const targetPhone = payload.recipientPhone || process.env.TEST_WHATSAPP_PHONE || '916382069963';
    const waResult = await whatsappService.sendNotification(targetPhone, {
      id: record.id,
      project: record.project.name,
      material: record.material.name,
      qty: record.qty,
      unit: record.material.unit,
      priority: record.priority,
      reason: record.reason,
      requester: record.requestedBy
    });

    if (waResult.mode === 'real_whatsapp' || waResult.mode === 'api' || waResult.mode === 'link') {
      await prisma.materialRequest.update({
        where: { id: record.id },
        data: {
          waMessageId: waResult.messageId || null,
          waStatus: waResult.status || (waResult.success ? 'sent' : 'failed'),
          waFailureReason: waResult.error || null,
          waSentAt: waResult.success ? new Date() : null
        }
      });
    }

    await logAgentAudit(user, 'AI_CREATE_MATERIAL_REQUEST', 'MaterialRequest', record.id, {
      qty: record.qty,
      material: record.material.name,
      whatsappMode: waResult.mode
    }, 'Material requisition confirmed via AI Agent', project.id);

    const waMsg =
      waResult.mode === 'real_whatsapp'
        ? `Real WhatsApp indent slip delivered directly to +${waResult.targetPhone}.`
        : `WhatsApp link generated for +${waResult.targetPhone} (connect QR in Material Requests for automatic sending).`;

    return {
      success: true,
      message: `Material request #${record.id.slice(-4).toUpperCase()} created for ${record.qty} ${record.material.unit} of ${record.material.name} (${record.project.name}). ${waMsg}`,
      data: { record, whatsapp: waResult },
      refreshScopes: ['materialRequests', 'materials']
    };
  }

  if (actionType === 'update_material_request_status') {
    const request = await prisma.materialRequest.findUnique({
      where: { id: payload.requestId },
      include: { material: true, project: true }
    });
    if (!request) throw new Error('Material request not found');
    if (user.role !== 'SUPER_ADMIN' && request.project.companyId !== user.companyId) {
      throw new Error('Unauthorized company access');
    }

    const finalStatus = payload.status;
    const updated = await prisma.$transaction(async (tx) => {
      if (finalStatus === 'Ready for Issue' || finalStatus === 'Issued') {
        const mat = await tx.material.findUnique({ where: { id: request.materialId } });
        if (mat && mat.stock < request.qty) {
          throw new Error(`Insufficient warehouse stock (${mat.stock} ${mat.unit} available, ${request.qty} requested).`);
        }
      }
      if (finalStatus === 'Issued' && request.status !== 'Issued') {
        await tx.material.update({
          where: { id: request.materialId },
          data: { stock: { decrement: request.qty } }
        });
      }
      const rec = await tx.materialRequest.update({
        where: { id: request.id },
        data: { status: finalStatus },
        include: { project: true, material: true }
      });
      await tx.materialRequestHistory.create({
        data: {
          requestId: request.id,
          status: finalStatus,
          changedById: user.id,
          remarks: payload.remarks || `Updated via AI Agent`
        }
      });
      return rec;
    });

    await logAgentAudit(user, 'AI_UPDATE_INDENT_STATUS', 'MaterialRequest', updated.id, { status: finalStatus }, payload.remarks, updated.projectId);

    return {
      success: true,
      message: `Indent #${updated.id.slice(-4).toUpperCase()} (${updated.material.name}) updated to "${finalStatus}".`,
      data: updated,
      refreshScopes: ['materialRequests', 'materials']
    };
  }

  if (actionType === 'create_task') {
    const project = await prisma.project.findUnique({ where: { id: payload.projectId } });
    if (!project) throw new Error('Project not found');
    if (user.role !== 'SUPER_ADMIN' && project.companyId !== user.companyId) {
      throw new Error('Unauthorized company access');
    }

    const task = await prisma.task.create({
      data: {
        title: payload.title,
        projectId: project.id,
        priority: payload.priority || 'Medium',
        status: 'Pending',
        dueDate: payload.dueDate ? new Date(payload.dueDate) : null,
        assigneeId: user.id
      }
    });

    await logAgentAudit(user, 'AI_CREATE_TASK', 'Task', task.id, { title: task.title, priority: task.priority }, 'Task created via AI Agent', project.id);

    return {
      success: true,
      message: `Task "${task.title}" (${task.priority} priority) created for ${project.name}.`,
      data: task,
      refreshScopes: ['tasks']
    };
  }

  if (actionType === 'report_issue') {
    const project = await prisma.project.findUnique({ where: { id: payload.projectId } });
    if (!project) throw new Error('Project not found');
    if (user.role !== 'SUPER_ADMIN' && project.companyId !== user.companyId) {
      throw new Error('Unauthorized company access');
    }

    const issue = await prisma.issue.create({
      data: {
        projectId: project.id,
        title: payload.title,
        category: payload.category || 'Site Operations',
        severity: payload.severity || 'Medium',
        description: payload.description,
        reportedBy: user.name,
        status: 'Open'
      }
    });

    await logAgentAudit(user, 'AI_REPORT_ISSUE', 'Issue', issue.id, { title: issue.title, severity: issue.severity }, 'Issue logged via AI Agent', project.id);

    return {
      success: true,
      message: `Issue "${issue.title}" (${issue.severity}) logged on ${project.name}.`,
      data: issue,
      refreshScopes: ['issues']
    };
  }

  if (actionType === 'log_safety_report') {
    const project = await prisma.project.findUnique({ where: { id: payload.projectId } });
    if (!project) throw new Error('Project not found');
    if (user.role !== 'SUPER_ADMIN' && project.companyId !== user.companyId) {
      throw new Error('Unauthorized company access');
    }

    const report = await prisma.safetyReport.create({
      data: {
        projectId: project.id,
        description: payload.description,
        severity: payload.severity || 'High',
        location: payload.location || 'Site Zone',
        correctiveAction: payload.correctiveAction || null,
        status: 'Open',
        reportedBy: user.name
      }
    });

    await logAgentAudit(user, 'AI_LOG_SAFETY_REPORT', 'SafetyReport', report.id, { severity: report.severity }, 'Safety report logged via AI Agent', project.id);

    return {
      success: true,
      message: `Safety report (${report.severity}) logged for ${project.name}.`,
      data: report,
      refreshScopes: ['safety']
    };
  }

  if (actionType === 'create_daily_report') {
    const project = await prisma.project.findUnique({ where: { id: payload.projectId } });
    if (!project) throw new Error('Project not found');
    if (user.role !== 'SUPER_ADMIN' && project.companyId !== user.companyId) {
      throw new Error('Unauthorized company access');
    }

    const report = await prisma.dailySiteReport.create({
      data: {
        projectId: project.id,
        workDescription: payload.workDescription,
        progressPct: parseFloat(payload.progressPct) || 0,
        manpowerCount: parseInt(payload.manpowerCount, 10) || 0,
        remarks: payload.remarks || null,
        createdBy: user.name
      }
    });

    await logAgentAudit(user, 'AI_CREATE_DSR', 'DailySiteReport', report.id, { manpower: report.manpowerCount, progress: report.progressPct }, 'DSR logged via AI Agent', project.id);

    return {
      success: true,
      message: `Daily Site Report submitted for ${project.name} (${report.manpowerCount} workers, ${report.progressPct}% progress).`,
      data: report,
      refreshScopes: ['reports']
    };
  }

  if (actionType === 'approve_or_reject_company') {
    const decision = payload.decision === 'REJECTED' ? 'REJECTED' : 'APPROVED';
    const company = await prisma.company.update({
      where: { id: payload.companyId },
      data: {
        status: decision,
        approvedAt: decision === 'APPROVED' ? new Date() : null,
        rejectionReason: decision === 'REJECTED' ? (payload.rejectionReason || 'Rejected by Super Admin') : null
      }
    });

    await logAgentAudit(user, `AI_COMPANY_${decision}`, 'Company', company.id, { status: decision }, payload.rejectionReason || 'Processed via AI Agent');

    return {
      success: true,
      message: `Company "${company.name}" has been ${decision.toLowerCase()}.`,
      data: company,
      refreshScopes: ['companies']
    };
  }

  throw new Error(`Unsupported action type: ${actionType}`);
}

/* ============================================================================
 * GEMINI FUNCTION CALLING DECLARATIONS
 * ========================================================================== */

const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'get_projects_summary',
        description: 'Get active construction projects, progress percentages, locations, and INR budgets.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            statusFilter: { type: SchemaType.STRING, description: 'Optional filter: PLANNING, ACTIVE, IN_PROGRESS, ON_HOLD, COMPLETED' }
          }
        }
      },
      {
        name: 'get_materials_inventory',
        description: 'Get warehouse material stock levels, units, and low-stock reorder warnings.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            lowStockOnly: { type: SchemaType.BOOLEAN, description: 'If true, only return materials at or below threshold' },
            search: { type: SchemaType.STRING, description: 'Optional material name or category filter' }
          }
        }
      },
      {
        name: 'get_material_requests',
        description: 'List material requisitions/indents with approval status, over-quota flags, and WhatsApp delivery status.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            statusFilter: { type: SchemaType.STRING, description: 'Optional status filter such as Pending, Approved, Issued' }
          }
        }
      },
      {
        name: 'get_tasks_and_issues',
        description: 'Inspect tasks, open site issues, and safety hazard reports across company projects.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            projectName: { type: SchemaType.STRING, description: 'Optional project name to filter by' }
          }
        }
      },
      {
        name: 'get_workforce_attendance',
        description: 'Get total workers by trade and today check-in attendance summary.',
        parameters: { type: SchemaType.OBJECT, properties: {} }
      },
      {
        name: 'get_market_prices',
        description: 'Get live construction market prices in INR for cement, TMT steel, sand, bricks, and aggregates.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            materialName: { type: SchemaType.STRING, description: 'Optional material filter' },
            city: { type: SchemaType.STRING, description: 'Optional city filter' }
          }
        }
      },
      {
        name: 'get_platform_governance',
        description: 'Super Admin only: inspect pending company registrations, approved companies, and platform totals.',
        parameters: { type: SchemaType.OBJECT, properties: {} }
      },
      {
        name: 'run_site_health_audit',
        description: 'Run a comprehensive AI audit detecting budget overruns, low stock, pending indents, safety hazards, and open issues.',
        parameters: { type: SchemaType.OBJECT, properties: {} }
      },
      {
        name: 'propose_create_material_request',
        description: 'Propose creating a new material request (indent) and sending a WhatsApp slip to the Store Manager. Requires user confirmation before saving.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            projectName: { type: SchemaType.STRING, description: 'Project name' },
            materialName: { type: SchemaType.STRING, description: 'Material name (e.g., Cement, Steel)' },
            qty: { type: SchemaType.NUMBER, description: 'Quantity requested' },
            priority: { type: SchemaType.STRING, description: 'Low, Medium, High, or Critical' },
            purpose: { type: SchemaType.STRING, description: 'Work area or construction purpose' },
            recipientPhone: { type: SchemaType.STRING, description: 'Optional Store Manager WhatsApp number' }
          },
          required: ['materialName', 'qty']
        }
      },
      {
        name: 'propose_update_material_request_status',
        description: 'Propose approving, issuing, or rejecting a pending material request (Store Manager / Company Admin / Super Admin).',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            materialName: { type: SchemaType.STRING, description: 'Material name of the pending request' },
            requestId: { type: SchemaType.STRING, description: 'Optional indent ID' },
            status: { type: SchemaType.STRING, description: 'Approved, Issued, or Rejected' },
            remarks: { type: SchemaType.STRING, description: 'Remarks or reason' }
          },
          required: ['status']
        }
      },
      {
        name: 'propose_create_task',
        description: 'Propose creating a new construction task under a project. Requires user confirmation.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            projectName: { type: SchemaType.STRING, description: 'Project name' },
            title: { type: SchemaType.STRING, description: 'Task title' },
            priority: { type: SchemaType.STRING, description: 'Low, Medium, or High' },
            dueDate: { type: SchemaType.STRING, description: 'Optional ISO date YYYY-MM-DD' }
          },
          required: ['title']
        }
      },
      {
        name: 'propose_report_issue',
        description: 'Propose logging a construction site issue. Requires user confirmation.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            projectName: { type: SchemaType.STRING, description: 'Project name' },
            title: { type: SchemaType.STRING, description: 'Short issue title' },
            description: { type: SchemaType.STRING, description: 'Detailed description' },
            severity: { type: SchemaType.STRING, description: 'Low, Medium, High, or Critical' },
            category: { type: SchemaType.STRING, description: 'Material, Labor, Quality, Equipment, or Site Operations' }
          },
          required: ['description']
        }
      },
      {
        name: 'propose_log_safety_report',
        description: 'Propose logging a site safety hazard observation. Requires user confirmation.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            projectName: { type: SchemaType.STRING, description: 'Project name' },
            description: { type: SchemaType.STRING, description: 'Hazard description' },
            severity: { type: SchemaType.STRING, description: 'Low, Medium, High, or Critical' },
            location: { type: SchemaType.STRING, description: 'Floor or site zone' }
          },
          required: ['description']
        }
      },
      {
        name: 'propose_create_daily_report',
        description: 'Propose creating a Daily Site Report (DSR). Requires user confirmation.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            projectName: { type: SchemaType.STRING, description: 'Project name' },
            workDescription: { type: SchemaType.STRING, description: 'Summary of work completed today' },
            progressPct: { type: SchemaType.NUMBER, description: 'Project completion %' },
            manpowerCount: { type: SchemaType.NUMBER, description: 'Number of workers active today' }
          },
          required: ['workDescription']
        }
      },
      {
        name: 'propose_approve_company',
        description: 'Super Admin only: propose approving or rejecting a pending company registration.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            companyName: { type: SchemaType.STRING, description: 'Company name or owner name' },
            decision: { type: SchemaType.STRING, description: 'APPROVED or REJECTED' },
            rejectionReason: { type: SchemaType.STRING, description: 'Reason if rejected' }
          },
          required: ['companyName', 'decision']
        }
      }
    ]
  }
];

/**
 * Dispatches a Gemini tool call to the matching backend implementation.
 */
async function dispatchToolCall(name, args, user) {
  switch (name) {
    case 'get_projects_summary':
      return { data: await toolGetProjectsSummary(user, args) };
    case 'get_materials_inventory':
      return { data: await toolGetMaterialsInventory(user, args) };
    case 'get_material_requests':
      return { data: await toolGetMaterialRequests(user, args) };
    case 'get_tasks_and_issues':
      return { data: await toolGetTasksAndIssues(user, args) };
    case 'get_workforce_attendance':
      return { data: await toolGetWorkforceAttendance(user) };
    case 'get_market_prices':
      return { data: await toolGetMarketPrices(user, args) };
    case 'get_platform_governance':
      return { data: await toolGetPlatformGovernance(user) };
    case 'run_site_health_audit':
      return { data: await toolRunSiteHealthAudit(user) };
    case 'propose_create_material_request':
      return await proposeAction('create_material_request', args, user);
    case 'propose_update_material_request_status':
      return await proposeAction('update_material_request_status', args, user);
    case 'propose_create_task':
      return await proposeAction('create_task', args, user);
    case 'propose_report_issue':
      return await proposeAction('report_issue', args, user);
    case 'propose_log_safety_report':
      return await proposeAction('log_safety_report', args, user);
    case 'propose_create_daily_report':
      return await proposeAction('create_daily_report', args, user);
    case 'propose_approve_company':
      return await proposeAction('approve_or_reject_company', args, user);
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

/* ============================================================================
 * GEMINI AGENTIC RUNNER
 * ========================================================================== */

async function runWithGemini(message, history, user) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY not configured');
  if (invalidGeminiKeys.has(apiKey)) {
    throw new Error('Cached invalid GEMINI_API_KEY; skipping remote call');
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  const systemInstruction = `You are BuildTrack AI Agent, an intelligent construction operations co-pilot inside the BuildTrack AI platform.
Current User: ${user.name} (${user.role}). Company ID: ${user.companyId || 'Platform Global'}.
Rules:
1. Always inspect live database data using your read tools before answering factual questions about projects, budgets, materials, indents, workers, issues, safety, or market prices.
2. Always display currency amounts in Indian Rupees (₹ INR), never USD ($).
3. You are role-based and confirmation-gated: when the user wants to create a material indent, create a task, report an issue/safety hazard, submit a daily report, approve a company, or update an indent status, call the matching "propose_*" tool. Never invent IDs or fake execution. If details (like quantity or project) are missing, ask a concise question.
4. Keep responses concise, structured with bullet points, and actionable.`;

  const geminiHistory = (Array.isArray(history) ? history : [])
    .slice(-8)
    .filter((m) => m && m.text && (m.sender === 'user' || m.sender === 'bot'))
    .map((m) => ({
      role: m.sender === 'user' ? 'user' : 'model',
      parts: [{ text: String(m.text) }]
    }));

  // Gemini chat history must start with user role
  while (geminiHistory.length > 0 && geminiHistory[0].role !== 'user') {
    geminiHistory.shift();
  }

  const modelCandidates = ['gemini-2.0-flash', 'gemini-1.5-flash'];
  let lastError = null;

  for (const modelName of modelCandidates) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction,
        tools: GEMINI_TOOLS
      });

      const chat = model.startChat({ history: geminiHistory });
      let response = (await chat.sendMessage(message)).response;

      const toolsUsed = [];
      let pendingAction = null;
      let loops = 0;

      while (loops < 4) {
        const calls = typeof response.functionCalls === 'function' ? response.functionCalls() : null;
        if (!calls || calls.length === 0) break;

        const fnResponses = [];
        for (const call of calls) {
          toolsUsed.push(call.name);
          const toolResult = await dispatchToolCall(call.name, call.args || {}, user);
          if (toolResult.pendingAction) {
            pendingAction = toolResult.pendingAction;
          }
          fnResponses.push({
            functionResponse: {
              name: call.name,
              response: toolResult
            }
          });
        }

        response = (await chat.sendMessage(fnResponses)).response;
        loops += 1;
      }

      const replyText = response.text();
      return {
        reply: replyText || (pendingAction ? pendingAction.summary : 'Done.'),
        toolsUsed: [...new Set(toolsUsed)],
        pendingAction,
        engine: 'gemini',
        model: modelName
      };
    } catch (err) {
      lastError = err;
      const errMsg = String(err?.message || '');
      if (
        errMsg.includes('401') ||
        errMsg.includes('API key not valid') ||
        errMsg.includes('API_KEY_INVALID') ||
        errMsg.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED')
      ) {
        invalidGeminiKeys.add(apiKey);
        break;
      }
    }
  }

  throw lastError || new Error('All Gemini models failed');
}

/* ============================================================================
 * SMART LOCAL AGENTIC FALLBACK ENGINE
 * ========================================================================== */

async function runWithLocalAgent(message, history, user) {
  let effectiveMsg = message.trim();

  // Support multi-turn follow-ups when answering an earlier clarification prompt
  if (Array.isArray(history) && history.length >= 2) {
    const prevMessages = history.slice(0, -1); // exclude current user message if present
    const lastBot = [...prevMessages].reverse().find((m) => m.sender === 'bot');
    const lastUser = [...prevMessages].reverse().find((m) => m.sender === 'user');
    if (
      lastBot?.text &&
      lastUser?.text &&
      (lastBot.text.includes('Available projects:') ||
        lastBot.text.includes('Available inventory:') ||
        lastBot.text.includes('How many ') ||
        lastBot.text.includes('What is the title') ||
        lastBot.text.includes('Which pending company'))
    ) {
      effectiveMsg = `${lastUser.text} ${effectiveMsg}`;
    }
  }

  const msg = effectiveMsg;
  const lower = msg.toLowerCase();
  const toolsUsed = [];

  // Fetch company context entities to support natural extraction
  const [projects, materials] = await Promise.all([
    prisma.project.findMany({ where: buildProjectWhere(user), select: { id: true, name: true } }),
    prisma.material.findMany({
      where: user.role === 'SUPER_ADMIN' ? {} : { companyId: user.companyId || '__none__' },
      select: { id: true, name: true, unit: true }
    })
  ]);

  const matchedProject = projects.find((p) => lower.includes(p.name.toLowerCase()));
  const matchedMaterial = materials.find((m) => {
    const words = m.name.toLowerCase().split(/\s+/);
    return lower.includes(m.name.toLowerCase()) || words.some((w) => w.length >= 4 && lower.includes(w));
  });
  const qtyMatch = lower.match(/\b(\d+(?:\.\d+)?)\s*(?:bags?|tons?|mt|units?|m3|pcs|kg|nos)?\b/);
  const phoneMatch = msg.match(/(?:\+?91[\s-]?)?([6-9]\d{9})\b/);

  // 1. Write Intent: Raise / Create / Order Material Request
  if (
    (lower.includes('request') || lower.includes('order') || lower.includes('indent') || lower.includes('send whatsapp')) &&
    (lower.includes('material') || !!matchedMaterial || lower.includes('cement') || lower.includes('steel') || lower.includes('sand') || lower.includes('brick'))
  ) {
    toolsUsed.push('propose_create_material_request');
    const qty = qtyMatch ? parseFloat(qtyMatch[1]) : null;
    const priority = lower.includes('urgent') || lower.includes('critical') ? 'Critical' : lower.includes('high') ? 'High' : 'Medium';
    const proposal = await proposeAction(
      'create_material_request',
      {
        projectName: matchedProject?.name,
        materialName: matchedMaterial?.name || (lower.includes('cement') ? 'Cement' : lower.includes('steel') ? 'Steel' : null),
        qty,
        priority,
        recipientPhone: phoneMatch ? phoneMatch[1] : undefined,
        purpose: 'Site Requirement (AI Agent)'
      },
      user
    );

    if (proposal.error) {
      return { reply: proposal.error, toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    if (proposal.needsClarification) {
      return { reply: proposal.message, toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    return {
      reply: `I've prepared a material indent slip for **${proposal.pendingAction.payload.qty} ${proposal.pendingAction.payload.unit} of ${proposal.pendingAction.payload.materialName}** on **${proposal.pendingAction.payload.projectName}**. Please review and confirm below to save & send the WhatsApp notification.`,
      toolsUsed,
      pendingAction: proposal.pendingAction,
      engine: 'local_agent'
    };
  }

  // 2. Write Intent: Approve / Issue Material Request
  if (
    (lower.includes('approve') || lower.includes('issue') || lower.includes('reject')) &&
    (lower.includes('indent') || lower.includes('request') || !!matchedMaterial) &&
    !lower.includes('company')
  ) {
    toolsUsed.push('propose_update_material_request_status');
    const status = lower.includes('reject') ? 'Rejected' : lower.includes('issue') ? 'Issued' : 'Approved';
    const proposal = await proposeAction(
      'update_material_request_status',
      { materialName: matchedMaterial?.name, status },
      user
    );
    if (proposal.error || proposal.needsClarification) {
      return { reply: proposal.error || proposal.message, toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    return {
      reply: `Ready to mark this requisition as **${status}**. Review and confirm below:`,
      toolsUsed,
      pendingAction: proposal.pendingAction,
      engine: 'local_agent'
    };
  }

  // 3. Write Intent: Super Admin Approve / Reject Company
  if (user.role === 'SUPER_ADMIN' && (lower.includes('approve') || lower.includes('reject')) && lower.includes('compan')) {
    toolsUsed.push('get_platform_governance', 'propose_approve_company');
    const decision = lower.includes('reject') ? 'REJECTED' : 'APPROVED';
    const gov = await toolGetPlatformGovernance(user);
    const mentioned = gov.pendingCompanies?.find(
      (c) => lower.includes(c.name.toLowerCase()) || lower.includes(c.ownerName.toLowerCase())
    );
    const targetName = mentioned?.name || (gov.pendingCompanies?.length === 1 ? gov.pendingCompanies[0].name : null);
    const proposal = await proposeAction('approve_or_reject_company', { companyName: targetName, decision }, user);
    if (proposal.error || proposal.needsClarification) {
      return { reply: proposal.error || proposal.message, toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    return {
      reply: `Prepared **${decision}** action for **${proposal.pendingAction.payload.companyName}**. Please confirm below:`,
      toolsUsed,
      pendingAction: proposal.pendingAction,
      engine: 'local_agent'
    };
  }

  // 4. Write Intent: Create Task
  if ((lower.includes('create') || lower.includes('add') || lower.includes('assign')) && lower.includes('task')) {
    toolsUsed.push('propose_create_task');
    const titleMatch = msg.match(/(?:task|called|titled|:)\s*["']?([^"'\n]+?)["']?(?:\s+(?:on|for|in)\s+|$)/i);
    const rawTitle = titleMatch ? titleMatch[1].replace(/\b(new|a|to|create|add)\b/gi, '').trim() : '';
    const priority = lower.includes('high') || lower.includes('urgent') ? 'High' : lower.includes('low') ? 'Low' : 'Medium';
    const proposal = await proposeAction(
      'create_task',
      {
        projectName: matchedProject?.name,
        title: rawTitle.length > 2 ? rawTitle : null,
        priority
      },
      user
    );
    if (proposal.error || proposal.needsClarification) {
      return { reply: proposal.error || proposal.message, toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    return {
      reply: `I've prepared a new **${priority}** priority task. Click **Confirm & Execute** below to add it:`,
      toolsUsed,
      pendingAction: proposal.pendingAction,
      engine: 'local_agent'
    };
  }

  // 5. Write Intent: Safety Hazard Report
  if ((lower.includes('log') || lower.includes('report') || lower.includes('add')) && lower.includes('safety')) {
    toolsUsed.push('propose_log_safety_report');
    const desc = msg.replace(/^(?:log|report|add)\s+(?:a\s+)?safety\s*(?:hazard|issue|report)?\s*(?::|-|about)?\s*/i, '').trim();
    const severity = lower.includes('critical') ? 'Critical' : lower.includes('low') ? 'Low' : 'High';
    const proposal = await proposeAction(
      'log_safety_report',
      { projectName: matchedProject?.name, description: desc || null, severity },
      user
    );
    if (proposal.error || proposal.needsClarification) {
      return { reply: proposal.error || proposal.message, toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    return {
      reply: `Prepared safety hazard log for **${matchedProject?.name || 'the project'}**. Please confirm:`,
      toolsUsed,
      pendingAction: proposal.pendingAction,
      engine: 'local_agent'
    };
  }

  // 6. Write Intent: Report Site Issue
  if ((lower.includes('log') || lower.includes('report') || lower.includes('create')) && lower.includes('issue')) {
    toolsUsed.push('propose_report_issue');
    const desc = msg.replace(/^(?:log|report|create)\s+(?:a|an)?\s*(?:site\s+)?issue\s*(?::|-|about)?\s*/i, '').trim();
    const severity = lower.includes('critical') ? 'Critical' : lower.includes('high') ? 'High' : 'Medium';
    const proposal = await proposeAction(
      'report_issue',
      { projectName: matchedProject?.name, description: desc || null, severity },
      user
    );
    if (proposal.error || proposal.needsClarification) {
      return { reply: proposal.error || proposal.message, toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    return {
      reply: `Prepared issue ticket (${severity} severity). Please confirm below:`,
      toolsUsed,
      pendingAction: proposal.pendingAction,
      engine: 'local_agent'
    };
  }

  // 7. Write Intent: Daily Site Report
  if ((lower.includes('submit') || lower.includes('log') || lower.includes('create')) && (lower.includes('daily report') || lower.includes('dsr') || lower.includes('site report'))) {
    toolsUsed.push('propose_create_daily_report');
    const desc = msg.replace(/^(?:submit|log|create)\s+(?:a\s+)?(?:daily\s+site\s+report|daily\s+report|dsr)\s*(?::|-|for)?\s*/i, '').trim();
    const manpowerMatch = lower.match(/(\d+)\s*(?:workers?|labour|labor|men|staff)/);
    const progressMatch = lower.match(/(\d+(?:\.\d+)?)\s*%/);
    const proposal = await proposeAction(
      'create_daily_report',
      {
        projectName: matchedProject?.name,
        workDescription: desc || null,
        manpowerCount: manpowerMatch ? parseInt(manpowerMatch[1], 10) : 0,
        progressPct: progressMatch ? parseFloat(progressMatch[1]) : undefined
      },
      user
    );
    if (proposal.error || proposal.needsClarification) {
      return { reply: proposal.error || proposal.message, toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    return {
      reply: `Ready to file your Daily Site Report. Confirm below to submit:`,
      toolsUsed,
      pendingAction: proposal.pendingAction,
      engine: 'local_agent'
    };
  }

  // 8. Read Intent: Site Health / Risk Audit
  if (lower.includes('audit') || lower.includes('risk') || lower.includes('alert') || lower.includes('health') || lower.includes('summary') || lower.includes('briefing')) {
    toolsUsed.push('run_site_health_audit');
    const audit = await toolRunSiteHealthAudit(user);
    if (audit.alertCount === 0) {
      return {
        reply: `**Site Health Audit Complete:**\nAll systems look healthy across ${audit.summary.projectsCount} project(s). No low-stock, budget overrun, or open safety alerts detected.`,
        toolsUsed,
        pendingAction: null,
        engine: 'local_agent'
      };
    }
    const alertLines = audit.alerts.map((a) => `• **[${a.severity}]** ${a.message}`).join('\n');
    return {
      reply: `**Site Health Audit (${audit.alertCount} Alert${audit.alertCount > 1 ? 's' : ''}):**\n${alertLines}\n\n• Active Projects: ${audit.summary.projectsCount} | Pending Tasks: ${audit.summary.pendingTasks} | Open Issues: ${audit.summary.openIssues}`,
      toolsUsed,
      pendingAction: null,
      engine: 'local_agent'
    };
  }

  // 9. Read Intent: Platform / Pending Companies (Super Admin)
  if (lower.includes('compan') || lower.includes('approval') || lower.includes('platform')) {
    toolsUsed.push('get_platform_governance');
    const gov = await toolGetPlatformGovernance(user);
    if (gov.error) {
      return { reply: gov.error, toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    const pendingText =
      gov.pendingCount > 0
        ? `\n\n**Pending Approvals:**\n${gov.pendingCompanies.map((c) => `• **${c.name}** — Owner: ${c.ownerName} (${c.email})`).join('\n')}`
        : '\nNo pending company approvals right now.';
    return {
      reply: `**Platform Overview:**\n• Companies: ${gov.totalCompanies} total (${gov.approvedCompanies} Approved, ${gov.pendingCount} Pending)\n• Total Users: ${gov.totalUsers} | Total Projects: ${gov.totalProjects}${pendingText}`,
      toolsUsed,
      pendingAction: null,
      engine: 'local_agent'
    };
  }

  // 10. Read Intent: Budget & Projects
  if (lower.includes('budget') || lower.includes('cost') || lower.includes('spent') || lower.includes('project')) {
    toolsUsed.push('get_projects_summary');
    const res = await toolGetProjectsSummary(user);
    if (res.count === 0) {
      return { reply: 'You currently have no projects accessible to your account.', toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    const list = res.projects
      .slice(0, 5)
      .map((p) => `• **${p.name}** (${p.status}) — ${p.progress}% done | Budget: ${p.budgetFormatted} (Spent: ${p.spentFormatted})`)
      .join('\n');
    return {
      reply: `**Project Portfolio (${res.count} Projects):**\n• Total Budget: ${res.totalBudgetFormatted}\n• Total Spent: ${res.totalSpentFormatted}\n• Remaining: ${res.remainingBudgetFormatted}\n\n${list}`,
      toolsUsed,
      pendingAction: null,
      engine: 'local_agent'
    };
  }

  // 11. Read Intent: Material Requests / Indents
  if (lower.includes('indent') || lower.includes('requisition') || lower.includes('pending request') || lower.includes('over quota') || lower.includes('over-quota')) {
    toolsUsed.push('get_material_requests');
    const reqs = await toolGetMaterialRequests(user, {});
    if (reqs.count === 0) {
      return { reply: 'No material requests found in the system.', toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    const lines = reqs.requests
      .slice(0, 5)
      .map((r) => `• **${r.material}** (${r.qty} ${r.unit}) for ${r.project} — Status: *${r.status}*${r.isExcess ? ' [Over-Quota]' : ''}`)
      .join('\n');
    return {
      reply: `**Material Requisitions (${reqs.count} recent, ${reqs.pendingCount} Pending):**\n${lines}`,
      toolsUsed,
      pendingAction: null,
      engine: 'local_agent'
    };
  }

  // 12. Read Intent: Market Prices
  if (lower.includes('market') || lower.includes('price') || lower.includes('rate')) {
    toolsUsed.push('get_market_prices');
    const prices = await toolGetMarketPrices(user, { materialName: matchedMaterial?.name });
    if (prices.count === 0) {
      return { reply: 'No market price benchmarks found right now.', toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    const lines = prices.prices
      .slice(0, 6)
      .map((p) => `• **${p.material}**${p.brand ? ` (${p.brand})` : ''}: ${p.priceFormatted} / ${p.unit} (${p.city})`)
      .join('\n');
    return {
      reply: `**Live Construction Market Rates (INR):**\n${lines}`,
      toolsUsed,
      pendingAction: null,
      engine: 'local_agent'
    };
  }

  // 13. Read Intent: Materials / Inventory / Stock
  if (lower.includes('material') || lower.includes('stock') || lower.includes('inventory') || lower.includes('low')) {
    toolsUsed.push('get_materials_inventory');
    const inv = await toolGetMaterialsInventory(user, { lowStockOnly: lower.includes('low') });
    if (inv.totalMaterials === 0) {
      return { reply: 'No warehouse materials are logged yet.', toolsUsed, pendingAction: null, engine: 'local_agent' };
    }
    const lines = inv.items
      .slice(0, 6)
      .map((m) => `• **${m.name}**: ${m.stock} ${m.unit}${m.isLowStock ? ' ⚠️ Low Stock' : ''}`)
      .join('\n');
    return {
      reply: `**Warehouse Inventory (${inv.totalMaterials} Items, ${inv.lowStockCount} Low Stock):**\n${lines}`,
      toolsUsed,
      pendingAction: null,
      engine: 'local_agent'
    };
  }

  // 14. Read Intent: Workforce / Attendance
  if (lower.includes('worker') || lower.includes('attendance') || lower.includes('team') || lower.includes('labour') || lower.includes('labor')) {
    toolsUsed.push('get_workforce_attendance');
    const wf = await toolGetWorkforceAttendance(user);
    const trades = Object.entries(wf.tradeBreakdown)
      .map(([t, c]) => `${t}: ${c}`)
      .join(', ');
    return {
      reply: `**Workforce & Today's Attendance (${wf.todayDate}):**\n• Registered Workers: ${wf.totalWorkers} (${wf.activeWorkers} Active)\n• Checked In Today: ${wf.checkedInToday} (${wf.verifiedToday} Verified)\n• Trades: ${trades || 'N/A'}`,
      toolsUsed,
      pendingAction: null,
      engine: 'local_agent'
    };
  }

  // 15. Read Intent: Tasks / Issues / Safety
  if (lower.includes('task') || lower.includes('issue') || lower.includes('safety') || lower.includes('hazard')) {
    toolsUsed.push('get_tasks_and_issues');
    const ti = await toolGetTasksAndIssues(user, { projectName: matchedProject?.name });
    const topTasks = ti.tasks.slice(0, 4).map((t) => `• ${t.title} (${t.status}, ${t.priority})`).join('\n');
    return {
      reply: `**Tasks, Issues & Safety Summary:**\n• Tasks: ${ti.taskSummary.total} total (${ti.taskSummary.pending} Pending, ${ti.taskSummary.completed} Done)\n• Open Issues: ${ti.openIssues.length}\n• Open Safety Hazards: ${ti.openSafetyHazards.length}${topTasks ? `\n\n**Recent Tasks:**\n${topTasks}` : ''}`,
      toolsUsed,
      pendingAction: null,
      engine: 'local_agent'
    };
  }

  // Default capability overview tailored to role
  const roleCapabilities = {
    SUPER_ADMIN: '• Audit platform health & check pending company approvals\n• Approve/reject pending companies (with confirmation)\n• Inspect global projects, budgets, and material requests',
    COMPANY_ADMIN: '• Run a site health & budget risk audit\n• Check warehouse stock, market prices, and workforce attendance\n• Create tasks, raise material requests, or approve pending indents',
    SITE_ENGINEER: '• Raise material indents & send real-time WhatsApp alerts (e.g. "Request 50 bags cement for ...")\n• Log Daily Site Reports, issues, or safety hazards\n• Check remaining project quotas, tasks, and attendance',
    STORE_MANAGER: '• Check low-stock inventory & pending material indents\n• Approve or issue pending material requests\n• Compare live market rates in INR',
    CONTRACTOR: '• Check assigned worker attendance & open tasks\n• Report site issues or safety hazards',
    CLIENT: '• Track your construction project progress & budget utilization\n• View active tasks and daily site summaries'
  };

  return {
    reply: `Hi **${user.name}**, I'm **BuildTrack AI Agent** (${user.role.replace(/_/g, ' ')} Mode).\n\nHere's what I can do for you:\n${roleCapabilities[user.role] || roleCapabilities.COMPANY_ADMIN}\n\nTry asking: *"Run a site health audit"* or *"Check low stock materials"*!`,
    toolsUsed: [],
    pendingAction: null,
    engine: 'local_agent'
  };
}

/**
 * Main AI Agent entrypoint called by chatController.
 */
exports.runAgent = async (message, history, rawUser) => {
  const user = await prisma.user.findUnique({
    where: { id: rawUser.id },
    select: { id: true, name: true, email: true, role: true, companyId: true }
  });
  if (!user) throw new Error('Authenticated user record not found');

  try {
    return await runWithGemini(message, history, user);
  } catch (geminiErr) {
    if (!String(geminiErr.message || '').includes('Cached invalid')) {
      console.warn('[BuildTrack AI Agent] Gemini unavailable, using Local Agentic Engine:', geminiErr.message);
    }
    const localResult = await runWithLocalAgent(message, history, user);
    return {
      ...localResult,
      fallbackReason: geminiErr.message
    };
  }
};

exports.executeConfirmedAction = executeConfirmedAction;
exports.ACTION_PERMISSIONS = ACTION_PERMISSIONS;
