const express = require('express');
const router = express.Router();
const chatController = require('../controllers/chatController');
const { protect } = require('../middleware/authMiddleware');

router.post('/', protect, chatController.chat);
router.post('/execute', protect, chatController.executeAction);
router.get('/capabilities', protect, chatController.getCapabilities);

module.exports = router;
