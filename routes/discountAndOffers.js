const express = require('express');
const router = express.Router();
const Posts = require('../models/post');
const { disconnect } = require('mongoose');


router.get('/', async (req, res) => {
    try {
        const discounts = await Posts.aggregate([
            {
                $match: {
                    // Public, actually-discounted, buyable listings only.
                    status: 'accepted',
                    in_stock: true,
                    sale: true,
                    discount: { $gt: 0 },
                },
            },
            { $sort: { updatedAt: -1, product_name: 1 } },
            { $limit: 40 },
        ]);

        res.status(200).send(discounts);
    } catch (error) {
        res.status(500).send(error.message);
    }
});

module.exports = router;
