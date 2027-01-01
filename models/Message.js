const mongoose = require('mongoose');
const messageSchema = new mongoose.Schema(
    {
        from: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Users',
            required: true,
        },
        to: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Users',
            required: true,
        },
        message: {
            type: String,
            maxlength: 1000,
            default: '',
        },
        edited: {
            type: Boolean,
            default: false,
        },

        editedAt: {
            type: Date,
            default: null,
        },

        warning: { type: Boolean, default: false },

        isImportant: { type: Boolean, default: false },

        replyTo: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Message',
            default: null,
        },

        fileUrl: String,
        fileType: String,

        // Compact listing card attached to an interest message.
        // Snapshot fields are derived by the server from the post,
        // never trusted from the client.
        postCard: {
            postId: { type: mongoose.Schema.Types.ObjectId, ref: 'Posts' },
            title: { type: String, maxlength: 200 },
            category: { type: String, maxlength: 100 },
            price: { type: Number, min: 0 },
            priceFrom: { type: Number, min: 0 },
            priceTo: { type: Number, min: 0 },
            imageUrl: { type: String, maxlength: 500 },
            urlPath: { type: String, maxlength: 500 },
        },

        status: {
            type: String,
            enum: ['pending', 'sent', 'delivered', 'seen'],
            default: 'pending',
        },

        deletedFor: [
            {
                type: mongoose.Schema.Types.ObjectId,
                ref: 'Users',
            },
        ],

        roomId: {
            type: String,
            required: true,
        },

        // Idempotency key supplied by the sending client: a
        // retry with the same key returns the original message
        // instead of creating a duplicate.
        clientMessageId: {
            type: String,
            maxlength: 100,
        },
    },
    { timestamps: true },
);

// indexes (optimized)
messageSchema.index({ roomId: 1, createdAt: -1 });
messageSchema.index({ to: 1, status: 1 });
messageSchema.index({ from: 1, to: 1 });
messageSchema.index({ to: 1, from: 1 });
// Unique per sender, only for messages that carry a key
// (partial, so keyless messages never collide on null).
messageSchema.index(
    { from: 1, clientMessageId: 1 },
    {
        unique: true,
        partialFilterExpression: { clientMessageId: { $type: 'string' } },
    },
);

module.exports = mongoose.model('Message', messageSchema);
