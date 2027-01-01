const crypto = require('crypto');
const bcrypt = require('bcrypt');
const User = require('../models/User');
const { sendEmail } = require('../utils/mailer');
const presence = require('../sockets/presence');

const RESET_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 دقيقة

const forgotPassword = async (req, res) => {
    try {
        const { email } = req.body;

        if (!email) {
            return res.status(400).json({
                message: 'Email is required',
            });
        }

        const normalizedEmail = email.trim().toLowerCase();

        const genericResponse = {
            message:
                'إذا كان هيدا الإيميل مسجل عنا، رح توصلك رسالة فيها رابط إعادة التعيين',
        };

        // Accept the account email or a verified recovery email.
        const user = await User.findOne({
            $or: [
                { email: normalizedEmail },
                {
                    recoveryEmail: normalizedEmail,
                    recoveryEmailVerified: true,
                },
            ],
        });

        // لا نكشف إذا الإيميل موجود أم لا
        if (!user) {
            return res.status(200).json(genericResponse);
        }

        // A mail/config failure must not 500 or reveal that the
        // account exists: log it server-side and still answer with
        // the generic response. The token is only saved after the
        // email is sent, so a failed send leaves no live reset link.
        try {
            const rawToken = crypto.randomBytes(32).toString('hex');

            const hashedToken = crypto
                .createHash('sha256')
                .update(rawToken)
                .digest('hex');

            const resetExpires = new Date(
                Date.now() + RESET_TOKEN_TTL_MS,
            );

            if (!process.env.CLIENT_URL) {
                throw new Error('CLIENT_URL is missing');
            }

            const resetUrl =
                `${process.env.CLIENT_URL}/reset-password/${rawToken}` +
                `?email=${encodeURIComponent(user.email)}`;

            // إرسال البريد أولاً — لبريد الاسترداد المؤكد فقط إذا
            // وُجد، وإلا لبريد الحساب
            const recipients = [
                user.recoveryEmailVerified && user.recoveryEmail
                    ? user.recoveryEmail
                    : user.email,
            ];
            for (const recipient of recipients) {
                await sendEmail({
                    to: recipient,
                subject: 'إعادة تعيين كلمة السر - صفقة',
                html: `
                    <div
                        dir="rtl"
                        style="font-family:sans-serif;line-height:1.6;"
                    >
                        <h2>إعادة تعيين كلمة السر</h2>

                        <p>
                            وصلنا طلب لإعادة تعيين كلمة السر لحسابك بصفقة.
                        </p>

                        <p>
                            اضغط على الرابط التالي
                            (صالح لمدة 15 دقيقة فقط):
                        </p>

                        <p>
                            <a
                                href="${resetUrl}"
                                style="
                                    display:inline-block;
                                    background:#0288D1;
                                    color:#fff;
                                    padding:10px 20px;
                                    border-radius:8px;
                                    text-decoration:none;
                                "
                            >
                                إعادة تعيين كلمة السر
                            </a>
                        </p>

                        <p>
                            إذا ما كنت أنت طلبت هيدا،
                            تجاهل هالرسالة ولا شي رح يتغير.
                        </p>
                    </div>
                `,
                });
            }

            // نحفظ الـtoken فقط بعد نجاح إرسال البريد
            user.resetPasswordToken = hashedToken;
            user.resetPasswordExpires = resetExpires;

            await user.save();

        } catch (mailError) {
            console.error('❌ forgotPassword mail error:', mailError);
        }

        return res.status(200).json(genericResponse);
    } catch (error) {
        console.error('❌ forgotPassword error:', error);

        return res.status(500).json({
            message: 'Something went wrong',
        });
    }
};

const resetPassword = async (req, res) => {
    try {
        const { token } = req.params;
        const { email, password } = req.body;

        if (!password || password.length < 8) {
            return res.status(400).json({
                message: 'Password must be at least 8 characters',
            });
        }

        const normalizedEmail = email?.trim().toLowerCase();

        const hashedToken = crypto
            .createHash('sha256')
            .update(token)
            .digest('hex');

        const user = await User.findOne({
            email: normalizedEmail,
            resetPasswordToken: hashedToken,
            resetPasswordExpires: {
                $gt: new Date(),
            },
        });

        if (!user) {
            return res.status(400).json({
                message: 'Invalid or expired reset link',
            });
        }

        user.password = await bcrypt.hash(password, 10);

        user.resetPasswordToken = undefined;
        user.resetPasswordExpires = undefined;

        // تسجيل خروج جميع الأجهزة
        user.tokenVersion = (user.tokenVersion || 0) + 1;

        await user.save();

        // tokenVersion bump ends live sockets too.
        presence.disconnectUserSockets(user._id, 'password_reset');

        return res.status(200).json({
            message: 'Password reset successful',
        });
    } catch (error) {
        console.error('❌ resetPassword error:', error);

        return res.status(500).json({
            message: 'Something went wrong',
        });
    }
};

const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 ساعة

// Sends a verification link to the account email. Throws on mail or
// configuration failure; callers decide whether that is fatal (it is
// not at registration: the account exists and can resend later).
const sendVerificationEmail = async (user, targetEmail = user.email, purpose = 'account') => {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto
        .createHash('sha256')
        .update(rawToken)
        .digest('hex');

    if (!process.env.CLIENT_URL) {
        throw new Error('CLIENT_URL is missing');
    }

    const verifyUrl =
        `${process.env.CLIENT_URL}/verify-email/${rawToken}` +
        `?email=${encodeURIComponent(targetEmail)}` +
        (purpose === 'recovery' ? '&purpose=recovery' : '');

    await sendEmail({
        to: targetEmail,
        subject: 'تأكيد بريدك الإلكتروني - صفقة',
        html: `
            <div dir="rtl" style="font-family:sans-serif;line-height:1.6;">
                <h2>أهلاً بك في صفقة</h2>
                <p>للتأكد أن هذا بريدك الحقيقي، اضغط الرابط التالي (صالح لمدة 24 ساعة):</p>
                <p>
                    <a href="${verifyUrl}" style="display:inline-block;background:#0288D1;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none;">
                        تأكيد البريد الإلكتروني
                    </a>
                </p>
                <p>تأكيد البريد مطلوب قبل نشر الإعلانات، ويتيح لك استعادة كلمة السر إذا نسيتها.</p>
                <p>إذا ما كنت أنت من أنشأ الحساب، تجاهل هالرسالة.</p>
            </div>
        `,
    });

    // Save the token only after the email went out.
    if (purpose === 'recovery') {
        user.recoveryVerificationToken = hashedToken;
        user.recoveryVerificationExpires = new Date(
            Date.now() + VERIFICATION_TOKEN_TTL_MS,
        );
    } else {
        user.emailVerificationToken = hashedToken;
        user.emailVerificationExpires = new Date(
            Date.now() + VERIFICATION_TOKEN_TTL_MS,
        );
    }
    await user.save();
};

const verifyEmail = async (req, res) => {
    try {
        const { token } = req.params;
        const normalizedEmail = req.body?.email?.trim().toLowerCase();

        if (!normalizedEmail) {
            return res.status(400).json({ message: 'Email is required' });
        }

        const hashedToken = crypto
            .createHash('sha256')
            .update(token)
            .digest('hex');

        if (req.body?.purpose === 'recovery') {
            const recoveryUser = await User.findOne({
                pendingRecoveryEmail: normalizedEmail,
                recoveryVerificationToken: hashedToken,
                recoveryVerificationExpires: { $gt: new Date() },
            }).select('+pendingRecoveryEmail');

            if (!recoveryUser) {
                return res.status(400).json({
                    message: 'Invalid or expired verification link',
                });
            }

            recoveryUser.recoveryEmail = normalizedEmail;
            recoveryUser.recoveryEmailVerified = true;
            recoveryUser.pendingRecoveryEmail = undefined;
            recoveryUser.recoveryVerificationToken = undefined;
            recoveryUser.recoveryVerificationExpires = undefined;
            await recoveryUser.save();

            return res.status(200).json({
                message: 'تم تأكيد بريد الاسترداد بنجاح',
            });
        }

        const user = await User.findOne({
            $or: [
                { email: normalizedEmail },
                { pendingEmail: normalizedEmail },
            ],
            emailVerificationToken: hashedToken,
            emailVerificationExpires: { $gt: new Date() },
        }).select('+pendingEmail');

        if (!user) {
            return res.status(400).json({
                message: 'Invalid or expired verification link',
            });
        }

        // Email change: the pending address becomes the account
        // email only now that its ownership is proven.
        if (user.pendingEmail && user.pendingEmail === normalizedEmail) {
            const taken = await User.findOne({
                email: normalizedEmail,
                _id: { $ne: user._id },
            }).select('_id');
            if (taken) {
                return res.status(409).json({
                    message: 'هذا البريد مسجل لحساب آخر',
                });
            }
            user.email = normalizedEmail;
            user.personalEmail = normalizedEmail;
            user.pendingEmail = undefined;
            // A Google link tied to the old address no longer proves
            // ownership of the new one.
            user.googleId = undefined;
        }

        user.emailVerified = true;
        user.emailVerificationToken = undefined;
        user.emailVerificationExpires = undefined;
        await user.save();

        return res.status(200).json({
            message: 'تم تأكيد بريدك الإلكتروني بنجاح',
        });
    } catch (error) {
        console.error('❌ verifyEmail error:', error);
        return res.status(500).json({ message: 'Something went wrong' });
    }
};

const resendVerification = async (req, res) => {
    try {
        const user = await User.findById(req.payload._id);

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (user.emailVerified) {
            return res.status(200).json({
                message: 'بريدك الإلكتروني مؤكد أصلاً',
            });
        }

        try {
            await sendVerificationEmail(user);
        } catch (mailError) {
            console.error('❌ resendVerification mail error:', mailError);
            return res.status(502).json({
                message:
                    'تعذّر إرسال رسالة التأكيد حالياً، حاول مرة ثانية بعد قليل',
            });
        }

        return res.status(200).json({
            message: 'أرسلنا رابط التأكيد إلى بريدك الإلكتروني',
        });
    } catch (error) {
        console.error('❌ resendVerification error:', error);
        return res.status(500).json({ message: 'Something went wrong' });
    }
};

const changeEmail = async (req, res) => {
    try {
        const newEmail = req.body?.newEmail?.trim().toLowerCase();
        const currentPassword = req.body?.currentPassword;

        if (!newEmail || !/^\S+@\S+\.\S+$/.test(newEmail)) {
            return res.status(400).json({
                message: 'أدخل بريداً إلكترونياً صحيحاً',
            });
        }

        const user = await User.findById(req.payload._id).select(
            '+password +pendingEmail',
        );
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (newEmail === user.email) {
            return res.status(400).json({
                message: 'هذا هو بريدك الحالي أصلاً',
            });
        }

        // Changing the login/recovery address requires proving the
        // current password, so a hijacked session alone cannot move
        // the account to an attacker's inbox.
        const passwordOk =
            currentPassword &&
            (await bcrypt.compare(currentPassword, user.password));
        if (!passwordOk) {
            return res.status(401).json({
                message: 'كلمة السر الحالية غير صحيحة',
            });
        }

        const taken = await User.findOne({
            email: newEmail,
            _id: { $ne: user._id },
        }).select('_id');
        if (taken) {
            return res.status(409).json({
                message: 'هذا البريد مسجل لحساب آخر',
            });
        }

        user.pendingEmail = newEmail;
        await user.save();

        try {
            await sendVerificationEmail(user, newEmail);
        } catch (mailError) {
            console.error('❌ changeEmail mail error:', mailError);
            return res.status(502).json({
                message:
                    'تعذّر إرسال رسالة التأكيد إلى البريد الجديد حالياً، حاول مرة ثانية بعد قليل',
            });
        }

        return res.status(200).json({
            message:
                'أرسلنا رابط تأكيد إلى بريدك الجديد. افتحه ليصبح بريد حسابك، وحتى ذلك يبقى بريدك الحالي كما هو.',
        });
    } catch (error) {
        console.error('❌ changeEmail error:', error);
        return res.status(500).json({ message: 'Something went wrong' });
    }
};

const setRecoveryEmail = async (req, res) => {
    try {
        const recoveryEmail = req.body?.recoveryEmail?.trim().toLowerCase();

        if (!recoveryEmail || !/^\S+@\S+\.\S+$/.test(recoveryEmail)) {
            return res.status(400).json({
                message: 'أدخل بريداً إلكترونياً صحيحاً',
            });
        }

        const user = await User.findById(req.payload._id).select(
            '+pendingRecoveryEmail +password',
        );
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        // Changing an existing verified recovery email requires
        // the current password, so a borrowed session cannot
        // redirect account recovery.
        if (user.recoveryEmailVerified && user.recoveryEmail && recoveryEmail !== user.recoveryEmail) {
            const { currentPassword } = req.body || {};
            if (!currentPassword || !(await bcrypt.compare(currentPassword, user.password))) {
                return res.status(401).json({ code: 'WRONG_CURRENT_PASSWORD', message: 'أدخل كلمة السر الحالية لتغيير بريد الاسترداد' });
            }
        }

        // Same address as a verified account email needs no second
        // verification round.
        if (recoveryEmail === user.email && user.emailVerified) {
            user.recoveryEmail = recoveryEmail;
            user.recoveryEmailVerified = true;
            user.pendingRecoveryEmail = undefined;
            await user.save();
            return res.status(200).json({
                message: 'تم حفظ بريد الاسترداد وتأكيده',
            });
        }

        user.pendingRecoveryEmail = recoveryEmail;
        await user.save();

        try {
            await sendVerificationEmail(user, recoveryEmail, 'recovery');
        } catch (mailError) {
            console.error('❌ setRecoveryEmail mail error:', mailError);
            return res.status(502).json({
                message:
                    'تعذّر إرسال رسالة التأكيد إلى بريد الاسترداد حالياً، حاول مرة ثانية بعد قليل',
            });
        }

        return res.status(200).json({
            message:
                'أرسلنا رابط تأكيد إلى بريد الاسترداد. افتحه ليصبح بإمكانك استعادة حسابك من خلاله.',
        });
    } catch (error) {
        console.error('❌ setRecoveryEmail error:', error);
        return res.status(500).json({ message: 'Something went wrong' });
    }
};

module.exports = {
    forgotPassword,
    resetPassword,
    sendVerificationEmail,
    verifyEmail,
    resendVerification,
    changeEmail,
    setRecoveryEmail,
};