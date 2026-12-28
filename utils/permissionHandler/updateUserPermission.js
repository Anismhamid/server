const User = require('../../models/User');

const allowedPermissions = [
    'canLogin',
    'canCreatePosts',
    'canSendMessages',
    'canSendOffers',
    'canUseAccount',
    'canAccessExistingData',
    'canViewMessages',
    'canViewMessageAuditLogs',
    'canManageReports',
    'canDeleteReports',
    'canReviewPosts',
    'canManageUsers',
    'canManageRoles',
    'canViewPayments',
    'canManageBlog',
    'canSendBroadcast',
    'canExportData',
];

const updateUserPermission = async (req, res) => {
    try {
        if (!req.payload?._id) {
            return res.status(401).json({
                success: false,
                code: 'UNAUTHORIZED',
                message: 'Authentication required',
            });
        }

        // فحص الدور الحالي من قاعدة البيانات
        const actor = await User.findById(req.payload._id).select(
            '_id role accountStatus permissions',
        );

        if (!actor) {
            return res.status(401).json({
                success: false,
                code: 'USER_NOT_FOUND',
                message: 'User not found',
            });
        }

        if (
            actor.accountStatus === 'disabled' ||
            actor.permissions?.canLogin === false ||
            actor.permissions?.canUseAccount === false
        ) {
            return res.status(403).json({
                success: false,
                code: 'ACCOUNT_ACCESS_DENIED',
                message: 'Account access denied',
            });
        }

        if (actor.role !== 'Admin') {
            return res.status(403).json({
                success: false,
                code: 'ADMIN_ONLY',
                message: 'Admins only',
            });
        }

        const { userId } = req.params;
        const { enabled } = req.body;
        const permission = req.permission;

        if (userId === actor._id.toString()) {
            return res.status(400).json({
                success: false,
                code: 'CANNOT_CHANGE_SELF_PERMISSIONS',
                message: 'You cannot change your own permissions',
            });
        }

        if (typeof enabled !== 'boolean') {
            return res.status(400).json({
                success: false,
                code: 'INVALID_PERMISSION_VALUE',
                message: 'enabled must be a boolean',
            });
        }

        if (!allowedPermissions.includes(permission)) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_PERMISSION',
                message: 'Invalid permission',
            });
        }

        const update = {
            $set: {
                [`permissions.${permission}`]: enabled,
            },
        };

        // Revoking login/account access ends existing sessions now.
        if (
            enabled === false &&
            (permission === 'canLogin' || permission === 'canUseAccount')
        ) {
            update.$inc = { tokenVersion: 1 };
            update.$set.status = false;
        }

        const user = await User.findByIdAndUpdate(userId, update, {
            new: true,
            runValidators: true,
        })
            .select('-password -__v')
            .lean();

        if (!user) {
            return res.status(404).json({
                success: false,
                code: 'USER_NOT_FOUND',
                message: 'User not found',
            });
        }

        const io = req.app.get('io');

        if (io) {
            io.emit('user:permissionChanged', {
                userId: user._id.toString(),
                permission,
                enabled,
            });
        }

        return res.status(200).json({
            success: true,
            message: 'Permission updated successfully',
            permission,
            enabled,
            user,
        });
    } catch (error) {
        console.error('Permission update error:', error);

        return res.status(500).json({
            success: false,
            code: 'PERMISSION_UPDATE_ERROR',
            message: 'Internal server error',
        });
    }
};

module.exports = {
    updateUserPermission,
};