const prisma = require('../config/prisma');
const { assertProjectAccess } = require('../utils/tenantGuard');

exports.createTask = async (req, res, next) => {
  try {
    if (!req.user.companyId && req.user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Must belong to a company' });
    }

    const { title, status, priority, progressPct, contractorId, actualStart, actualEnd, dueDate, assigneeId, projectId } = req.body;
    await assertProjectAccess(projectId, req.user);

    const record = await prisma.task.create({
      data: {
        title,
        status: status || 'Pending',
        priority: priority || 'Medium',
        progressPct: progressPct !== undefined ? Number(progressPct) || 0 : 0,
        contractorId: contractorId || null,
        actualStart: actualStart ? new Date(actualStart) : null,
        actualEnd: actualEnd ? new Date(actualEnd) : null,
        dueDate: dueDate ? new Date(dueDate) : null,
        assigneeId: assigneeId || null,
        projectId
      }
    });
    res.status(201).json(record);
  } catch (error) {
    next(error);
  }
};

exports.getCompanyTasks = async (req, res, next) => {
  try {
    if (!req.user.companyId && req.user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Must belong to a company' });
    }

    const whereClause = req.user.role === 'SUPER_ADMIN' ? {} : { companyId: req.user.companyId };
    if (req.user.role === 'CLIENT') {
      const dbUser = await prisma.user.findUnique({ where: { id: req.user.id }, select: { name: true } });
      whereClause.client = dbUser?.name || '__none__';
    }

    const projects = await prisma.project.findMany({ where: whereClause, select: { id: true } });
    const projectIds = projects.map(p => p.id);
    const records = await prisma.task.findMany({ where: { projectId: { in: projectIds } } });
    res.status(200).json(records);
  } catch (error) {
    next(error);
  }
};

exports.updateTask = async (req, res, next) => {
  try {
    const { id } = req.params;
    const record = await prisma.task.findUnique({ where: { id } });
    if (!record) return res.status(404).json({ message: 'Not found' });

    await assertProjectAccess(record.projectId, req.user);

    const { title, status, priority, progressPct, contractorId, actualStart, actualEnd, dueDate, assigneeId } = req.body;
    const updateData = {};
    if (title !== undefined) updateData.title = title;
    if (status !== undefined) updateData.status = status;
    if (priority !== undefined) updateData.priority = priority;
    if (progressPct !== undefined) updateData.progressPct = Number(progressPct) || 0;
    if (contractorId !== undefined) updateData.contractorId = contractorId;
    if (actualStart !== undefined) updateData.actualStart = actualStart ? new Date(actualStart) : null;
    if (actualEnd !== undefined) updateData.actualEnd = actualEnd ? new Date(actualEnd) : null;
    if (dueDate !== undefined) updateData.dueDate = dueDate ? new Date(dueDate) : null;
    if (assigneeId !== undefined) updateData.assigneeId = assigneeId;

    const updated = await prisma.task.update({
      where: { id },
      data: updateData
    });
    res.status(200).json(updated);
  } catch (error) {
    next(error);
  }
};
