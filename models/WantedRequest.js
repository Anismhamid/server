const mongoose = require('mongoose');

const wantedRequestSchema = new mongoose.Schema(
    {
        owner: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Users',
            required: true,
            index: true,
        },
        title: {
            type: String,
            required: true,
            trim: true,
            minlength: 3,
            maxlength: 120,
        },
        description: {
            type: String,
            trim: true,
            maxlength: 1000,
            default: '',
        },
        category: {
            type: String,
            required: true,
            trim: true,
            maxlength: 60,
        },
        subcategory: {
            type: String,
            trim: true,
            maxlength: 60,
            default: '',
        },
        location: {
            type: String,
            required: true,
            trim: true,
            maxlength: 100,
        },
        budgetMin: {
            type: Number,
            min: 0,
            max: 10000000,
            default: null,
        },
        budgetMax: {
            type: Number,
            min: 0,
            max: 10000000,
            default: null,
        },
        status: {
            type: String,
            enum: ['open', 'closed'],
            default: 'open',
            index: true,
        },
    },
    { timestamps: true },
);

wantedRequestSchema.index({ status: 1, createdAt: -1 });
wantedRequestSchema.index({ category: 1, status: 1, createdAt: -1 });
wantedRequestSchema.index({ owner: 1, createdAt: -1 });

module.exports =
    mongoose.models.WantedRequest ||
    mongoose.model('WantedRequest', wantedRequestSchema);
