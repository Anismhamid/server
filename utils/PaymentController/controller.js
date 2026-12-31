const Posts = require('../../models/post');
const FeaturedAd = require('../../models/FeaturedAd');
const Stripe = require('stripe');
const { PROMOTION_PLANS, DAY_MS } = require('../../config/promotionPlans');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

module.exports = async (req, res) => {
    console.log('=== STRIPE WEBHOOK CALLED ===');
    console.log('Time:', new Date().toISOString());

    const sig = req.headers['stripe-signature'];

    if (!sig) {
        console.error('❌ Missing stripe-signature');
        return res.status(400).send('Missing signature');
    }

    let event;

    try {
        event = stripe.webhooks.constructEvent(
            req.body,
            sig,
            process.env.STRIPE_WEBHOOK_SECRET,
        );
    } catch (err) {
        console.error('❌ Stripe signature verification failed:', err.message);

        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    console.log('EVENT TYPE:', event.type);
    console.log('EVENT ID:', event.id);

    try {
        if (event.type === 'checkout.session.completed') {
            const session = event.data.object;

            console.log('Checkout Session:', session.id);
            console.log('Payment status:', session.payment_status);

            if (session.payment_status !== 'paid') {
                console.log('⚠️ Payment not completed, skipping');

                return res.json({ received: true });
            }

            const metadata = session.metadata || {};

            const { userId, listingId, type, startDate, endDate } = metadata;

            console.log('Metadata:', metadata);

            if (!userId || !listingId || !type || !startDate || !endDate) {
                console.error('❌ Missing required metadata');

                return res.json({ received: true });
            }

            const plan = PROMOTION_PLANS[type];

            if (!plan) {
                console.error('❌ Invalid promotion type:', type);

                return res.json({ received: true });
            }

            // The amount actually paid must match the server-side plan
            // price; metadata alone is never trusted.
            if (
                session.currency !== 'ils' ||
                session.amount_total !== plan.price * 100
            ) {
                console.error(
                    '❌ Amount/currency mismatch:',
                    session.amount_total,
                    session.currency,
                );

                return res.json({ received: true });
            }

            const start = new Date(startDate);
            const end = new Date(endDate);

            if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
                console.error('❌ Invalid dates');

                return res.json({ received: true });
            }

            // Duration is capped at the plan length, whatever the
            // metadata says (protects against sessions created before
            // server-side durations, or tampered metadata).
            if (
                end <= start ||
                end.getTime() - start.getTime() > plan.days * DAY_MS
            ) {
                console.error('❌ Promotion duration exceeds plan');

                return res.json({ received: true });
            }

            /*
             * Verify listing
             */
            const listing = await Posts.findById(listingId);

            if (!listing || listing.status !== 'accepted') {
                console.error('❌ Listing missing/not approved, refunding:', listingId);
                if (session.payment_intent) {
                    await stripe.refunds.create({ payment_intent: session.payment_intent }).catch((e) => console.error('Refund failed:', e.message));
                }
                return res.json({ received: true, refunded: true });
            }

            if (listing.seller.toString() !== userId.toString()) {
                console.error('❌ Buyer is not the listing owner, refunding');
                if (session.payment_intent) {
                    await stripe.refunds.create(
                        { payment_intent: session.payment_intent },
                        { idempotencyKey: `owner-${session.id}` },
                    ).catch((e) => console.error('Refund failed:', e.message));
                }
                return res.json({ received: true, refunded: true });
            }


            /*
             * Prevent duplicate webhook processing
             */
            const existingAd = await FeaturedAd.findOne({
                stripeSessionId: session.id,
            });

            if (existingAd) {
                console.log('⚠️ Session already processed:', session.id);

                return res.json({
                    received: true,
                    alreadyProcessed: true,
                });
            }

            const overlapping = await FeaturedAd.findOne({
                listingId, type, isActive: true,
                stripeSessionId: { $ne: session.id },
                startDate: { $lte: end }, endDate: { $gte: start },
            });
            if (overlapping) {
                console.error('⚠️ Overlapping promotion, refunding duplicate:', session.id);
                if (session.payment_intent) {
                    await stripe.refunds.create(
                        { payment_intent: session.payment_intent },
                        { idempotencyKey: `dup-${session.id}` },
                    );
                }
                return res.json({ received: true, refunded: true });
            }

            /*
             * Create FeaturedAd
             */
            const dbSession = await FeaturedAd.startSession();

            try {
                dbSession.startTransaction();

                const [newAd] = await FeaturedAd.create(
                    [
                        {
                            userId,
                            listingId,
                            type,
                            startDate: start,
                            endDate: end,
                            isActive: true,
                            paid: true,
                            stripeSessionId: session.id,
                            stripePaymentIntentId: session.payment_intent,
                        },
                    ],
                    {
                        session: dbSession,
                    },
                );

                const priority = { homepage: 3, top: 2, highlight: 1 }[type] || 1;
                const startsNow = start <= new Date();
                const updatedPost = startsNow ? await Posts.findOneAndUpdate(
                    { _id: listingId, promotionPriority: { $lt: priority } },
                    {
                        $set: {
                            featured: true,
                            promotionPriority: priority,
                            promotionUntil: end,
                        },
                    },
                    {
                        new: true,
                        session: dbSession,
                    },
                ) : null;

                await dbSession.commitTransaction();

                console.log('✅ FeaturedAd created:', newAd._id);

                console.log('✅ Post featured:', updatedPost?._id);
            } catch (err) {
                await dbSession.abortTransaction();

                console.error('❌ Transaction failed:', err);

                throw err;
            } finally {
                await dbSession.endSession();
            }
        } else if (
            event.type === 'charge.refunded' ||
            event.type === 'charge.dispute.created'
        ) {
            // A refunded/disputed promotion must not stay active.
            const paymentIntentId = event.data.object.payment_intent;

            if (paymentIntentId) {
                const ad = await FeaturedAd.findOneAndUpdate(
                    { stripePaymentIntentId: paymentIntentId },
                    { $set: { isActive: false, paid: false } },
                    { new: true },
                );

                if (ad) {
                    const otherActive = await FeaturedAd.exists({
                        listingId: ad.listingId,
                        isActive: true,
                        endDate: { $gte: new Date() },
                    });

                    if (!otherActive) {
                        await Posts.findByIdAndUpdate(ad.listingId, {
                            $set: { featured: false, promotionPriority: 0, promotionUntil: null },
                        });
                    }

                    console.log(
                        '↩️ Promotion deactivated after refund/dispute:',
                        ad._id,
                    );
                }
            }
        } else if (event.type === 'payment_intent.succeeded') {

        /*
         * Payment intent is only logged.
         * Do NOT create FeaturedAd here.
         */
            const paymentIntent = event.data.object;

            console.log('💰 PaymentIntent succeeded:', paymentIntent.id);
        } else if (event.type === 'payment_intent.created') {
            console.log('PaymentIntent created');
        } else if (event.type === 'charge.succeeded') {
            console.log('Charge succeeded');
        } else {
            console.log('Unhandled event:', event.type);
        }

        return res.json({
            received: true,
        });
    } catch (err) {
        console.error('❌ Webhook processing error:', err);

        return res.status(500).json({
            message: 'Webhook failed',
        });
    }
};
