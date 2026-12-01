const prisma = require('../config/prisma');
const { assertProjectAccess } = require('../utils/tenantGuard');

exports.createSafetyReport = async (req, res, next) => {
  try {
    const { projectId, description, severity, location, correctiveAction, photoUrl } = req.body;

    if (!projectId || !description) {
      return res.status(400).json({ message: 'Project ID and Description are required' });
    }

    await assertProjectAccess(projectId, req.user);

    const dbUser = await prisma.user.findUnique({ where: { id: req.user.id }, select: { name: true } });

    const report = await prisma.safetyReport.create({
      data: {
        projectId,
        description,
        severity: severity || 'Medium',
        location: location || null,
        correctiveAction: correctiveAction || null,
        photoUrl: photoUrl || null,
        status: 'Open',
        reportedBy: dbUser?.name || req.user.email || 'Unknown',
      }
    });

    res.status(201).json({ success: true, report });
  } catch (error) {
    next(error);
  }
};

exports.getSafetyReports = async (req, res, next) => {
  try {
    const { projectId } = req.query;

    if (!req.user.companyId && req.user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'User must belong to a company' });
    }

    let whereClause = req.user.role === 'SUPER_ADMIN' ? {} : { project: { companyId: req.user.companyId } };

    if (projectId) {
      whereClause.projectId = projectId;
    }

    if (req.user.role === 'CLIENT') {
      const dbUser = await prisma.user.findUnique({ where: { id: req.user.id }, select: { name: true } });
      whereClause.project = { ...whereClause.project, client: dbUser?.name || '__none__' };
    }

    const reports = await prisma.safetyReport.findMany({
      where: whereClause,
      orderBy: { reportDate: 'desc' },
      include: { project: true }
    });

    res.status(200).json({ success: true, reports });
  } catch (error) {
    next(error);
  }
};

exports.updateSafetyReport = async (req, res, next) => {
  try {
    const { id } = req.params;
    const existing = await prisma.safetyReport.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ message: 'Safety report not found' });
    }

    await assertProjectAccess(existing.projectId, req.user);

    const { description, severity, location, correctiveAction, status, photoUrl } = req.body;
    const updateData = {};
    if (description !== undefined) updateData.description = description;
    if (severity !== undefined) updateData.severity = severity;
    if (location !== undefined) updateData.location = location;
    if (correctiveAction !== undefined) updateData.correctiveAction = correctiveAction;
    if (status !== undefined) updateData.status = status;
    if (photoUrl !== undefined) updateData.photoUrl = photoUrl;

    const report = await prisma.safetyReport.update({
      where: { id },
      data: updateData
    });

    res.status(200).json({ success: true, report });
  } catch (error) {
    next(error);
  }
};
