const prisma = require('../config/prisma');

/**
 * Verifies that a project exists and belongs to the authenticated user's company
 * (unless the user is SUPER_ADMIN). Throws an error with statusCode on failure.
 */
async function assertProjectAccess(projectId, user) {
  if (!projectId) {
    const err = new Error('Project ID is required.');
    err.statusCode = 400;
    throw err;
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, companyId: true }
  });

  if (!project) {
    const err = new Error('Project not found.');
    err.statusCode = 404;
    throw err;
  }

  if (user.role !== 'SUPER_ADMIN' && (!user.companyId || project.companyId !== user.companyId)) {
    const err = new Error('Not authorized to access resources outside your company.');
    err.statusCode = 403;
    throw err;
  }

  return project;
}

module.exports = { assertProjectAccess };
