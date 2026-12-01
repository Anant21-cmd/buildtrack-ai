const prisma = require('../config/prisma');
const { assertProjectAccess } = require('../utils/tenantGuard');

exports.createIssue = async (req, res, next) => {
  try {
    if (!req.user.companyId && req.user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Must belong to a company' });
    }

    const { title, category, severity, status, description, reportedBy, projectId } = req.body;
    await assertProjectAccess(projectId, req.user);

    const record = await prisma.issue.create({
      data: {
        title,
        category: category || 'Site Operations',
        severity: severity || 'Medium',
        status: status || 'Open',
        description: description || title,
        reportedBy: reportedBy || req.user.email || 'Authorized User',
        projectId
      }
    });
    res.status(201).json(record);
  } catch (error) {
    next(error);
  }
};

exports.getCompanyIssues = async (req, res, next) => {
  try {
    if (!req.user.companyId && req.user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Must belong to a company' });
    }

    const projectWhere = req.user.role === 'SUPER_ADMIN' ? {} : { companyId: req.user.companyId };
    const projects = await prisma.project.findMany({ where: projectWhere, select: { id: true } });
    const projectIds = projects.map(p => p.id);
    const records = await prisma.issue.findMany({ where: { projectId: { in: projectIds } } });
    res.status(200).json(records);
  } catch (error) {
    next(error);
  }
};

exports.updateIssue = async (req, res, next) => {
  try {
    const { id } = req.params;
    const record = await prisma.issue.findUnique({ where: { id } });
    if (!record) return res.status(404).json({ message: 'Not found' });

    await assertProjectAccess(record.projectId, req.user);

    const { title, category, severity, status, description } = req.body;
    const updateData = {};
    if (title !== undefined) updateData.title = title;
    if (category !== undefined) updateData.category = category;
    if (severity !== undefined) updateData.severity = severity;
    if (status !== undefined) updateData.status = status;
    if (description !== undefined) updateData.description = description;

    const updated = await prisma.issue.update({
      where: { id },
      data: updateData
    });
    res.status(200).json(updated);
  } catch (error) {
    next(error);
  }
};
