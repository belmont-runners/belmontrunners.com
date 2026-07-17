import * as functions from 'firebase-functions/v1'
import * as Admin from 'firebase-admin'
import StripeAPI from 'stripe'
import extendMembershipExpiry from './extendMembershipExpiry'
import { User } from './User'

const {
  info,
  warn,
} = require("firebase-functions/logger");
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
dayjs.extend(utc)

interface StripeWebhookConfig {
  secretKeys: {
    test: string
    live: string
  }
  webhookSecrets: {
    test: string
    live: string
  }
}

const StripeWebhook = (admin: Admin.app.App, config: StripeWebhookConfig) => {
  const stripeLive = new StripeAPI(config.secretKeys.live, {
    apiVersion: '2026-06-24.dahlia'
  })
  const stripeTest = new StripeAPI(config.secretKeys.test, {
    apiVersion: '2026-06-24.dahlia'
  })

  const firestore = admin.firestore()

  // Server-to-server webhook calls carry no browser origin to key the live/test split off
  // (unlike the callable functions in stripe.ts), so verify against both signing secrets instead.
  const verifyEvent = (rawBody: Buffer, signature: string): StripeAPI.Event => {
    try {
      return stripeLive.webhooks.constructEvent(rawBody, signature, config.webhookSecrets.live)
    } catch (liveErr) {
      try {
        return stripeTest.webhooks.constructEvent(rawBody, signature, config.webhookSecrets.test)
      } catch (testErr) {
        warn('stripeWebhook signature verification failed for both live and test secrets.', { liveErr, testErr })
        throw testErr
      }
    }
  }

  const findUidBySubscriptionId = async (stripeSubscriptionId: string): Promise<string | undefined> => {
    const snapshot = await firestore.collection('users')
      .where('stripeSubscriptionId', '==', stripeSubscriptionId)
      .limit(1)
      .get()
    return snapshot.empty ? undefined : snapshot.docs[0].id
  }

  // Single writer for "a subscription payment succeeded, extend membership" — used by both
  // the initial checkout.session.completed and every subsequent invoice.paid renewal.
  const recordSubscriptionPayment = async (uid: string, opts: {
    stripeCustomerId: string
    stripeSubscriptionId: string
    confirmationNumber: string
    paidAmountInCents: number
  }): Promise<void> => {
    const userDataRef = firestore.doc(`users/${uid}`)
    const transactionsRef = firestore.doc(`users/${uid}/transactions/${dayjs().utc().format()}`)
    const transactionsLastRef = firestore.doc(`users/${uid}/transactions/latest`)

    const userDoc = await userDataRef.get()
    const userDataJS: User = userDoc.data() as User
    const newMembershipExpiresAt = extendMembershipExpiry(userDataJS.membershipExpiresAt)

    const values = {
      stripeResponse: { subscriptionId: opts.stripeSubscriptionId },
      paidAt: dayjs().utc().format(),
      paidAmount: opts.paidAmountInCents / 100,
      confirmationNumber: opts.confirmationNumber
    }

    await Promise.all([
      transactionsRef.set(values),
      transactionsLastRef.set(values),
      userDataRef.set({
        notInterestedInBecomingAMember: false,
        membershipExpiresAt: newMembershipExpiresAt.utc().format(),
        stripeCustomerId: opts.stripeCustomerId,
        stripeSubscriptionId: opts.stripeSubscriptionId,
        stripeSubscriptionStatus: 'active'
      }, { merge: true })
    ])

    await firestore.collection('mail').add({
      toUids: [uid],
      bcc: 'membership@belmontrunners.com',
      template: {
        name: "welcome",
        data: {
          displayName: userDataJS.displayName,
        },
      },
    })
  }

  const handleCheckoutSessionCompleted = async (session: StripeAPI.Checkout.Session): Promise<void> => {
    if (session.mode !== 'subscription') {
      // One-time payment sessions are confirmed by the client via confirmCheckoutSession, not here.
      return
    }
    const uid = session.metadata?.uid
    if (!uid) {
      warn('checkout.session.completed missing uid metadata.', { sessionId: session.id })
      return
    }
    const stripeCustomerId = typeof session.customer === 'string' ? session.customer : session.customer?.id
    const stripeSubscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id
    if (!stripeCustomerId || !stripeSubscriptionId) {
      warn('checkout.session.completed missing customer/subscription id.', { sessionId: session.id, uid })
      return
    }

    await recordSubscriptionPayment(uid, {
      stripeCustomerId,
      stripeSubscriptionId,
      confirmationNumber: stripeSubscriptionId,
      paidAmountInCents: session.amount_total || 0
    })
    info('checkout.session.completed processed.', { uid, stripeSubscriptionId })
  }

  const handleInvoicePaid = async (invoice: StripeAPI.Invoice): Promise<void> => {
    if (invoice.billing_reason !== 'subscription_cycle') {
      // The first invoice on a new subscription (billing_reason: 'subscription_create') is
      // already handled by checkout.session.completed above — only true renewals reach here.
      return
    }
    const subscriptionDetails = invoice.parent?.subscription_details
    const stripeSubscriptionId = typeof subscriptionDetails?.subscription === 'string'
      ? subscriptionDetails.subscription
      : subscriptionDetails?.subscription?.id
    if (!stripeSubscriptionId) {
      warn('invoice.paid missing subscription id.', { invoiceId: invoice.id })
      return
    }

    const uid = await findUidBySubscriptionId(stripeSubscriptionId)
    if (!uid) {
      warn('invoice.paid: no user found for subscription.', { stripeSubscriptionId, invoiceId: invoice.id })
      return
    }

    const stripeCustomerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
    if (!stripeCustomerId) {
      warn('invoice.paid missing customer id.', { invoiceId: invoice.id, uid })
      return
    }

    await recordSubscriptionPayment(uid, {
      stripeCustomerId,
      stripeSubscriptionId,
      confirmationNumber: invoice.id || stripeSubscriptionId,
      paidAmountInCents: invoice.amount_paid || 0
    })
    info('invoice.paid (renewal) processed.', { uid, stripeSubscriptionId })
  }

  const handleSubscriptionUpdated = async (subscription: StripeAPI.Subscription): Promise<void> => {
    const uid = subscription.metadata?.uid || await findUidBySubscriptionId(subscription.id)
    if (!uid) {
      warn('customer.subscription.updated: no user found for subscription.', { subscriptionId: subscription.id })
      return
    }
    // membershipExpiresAt is exclusively invoice-driven — never touched here.
    await firestore.doc(`users/${uid}`).set({ stripeSubscriptionStatus: subscription.status }, { merge: true })
    info('customer.subscription.updated processed.', { uid, status: subscription.status })
  }

  const handleSubscriptionDeleted = async (subscription: StripeAPI.Subscription): Promise<void> => {
    const uid = subscription.metadata?.uid || await findUidBySubscriptionId(subscription.id)
    if (!uid) {
      warn('customer.subscription.deleted: no user found for subscription.', { subscriptionId: subscription.id })
      return
    }
    await firestore.doc(`users/${uid}`).set({ stripeSubscriptionStatus: 'canceled' }, { merge: true })
    info('customer.subscription.deleted processed.', { uid })
  }

  return async (req: functions.https.Request, res: functions.Response): Promise<void> => {
    const signature = req.headers['stripe-signature']
    if (!signature || typeof signature !== 'string') {
      warn('stripeWebhook called without a stripe-signature header.')
      res.status(400).send('Missing stripe-signature header.')
      return
    }

    let event: StripeAPI.Event
    try {
      event = verifyEvent(req.rawBody, signature)
    } catch (err) {
      res.status(400).send('Webhook signature verification failed.')
      return
    }

    const eventRef = firestore.doc(`stripeWebhookEvents/${event.id}`)
    const existingEvent = await eventRef.get()
    if (existingEvent.exists) {
      info('stripeWebhook: event already processed, skipping.', { eventId: event.id, type: event.type })
      res.status(200).send()
      return
    }

    try {
      switch (event.type) {
        case 'checkout.session.completed':
          await handleCheckoutSessionCompleted(event.data.object as StripeAPI.Checkout.Session)
          break
        case 'invoice.paid':
          await handleInvoicePaid(event.data.object as StripeAPI.Invoice)
          break
        case 'customer.subscription.updated':
          await handleSubscriptionUpdated(event.data.object as StripeAPI.Subscription)
          break
        case 'customer.subscription.deleted':
          await handleSubscriptionDeleted(event.data.object as StripeAPI.Subscription)
          break
        default:
          info('stripeWebhook: ignoring unhandled event type.', { type: event.type })
      }
      await eventRef.set({ type: event.type, receivedAt: dayjs().utc().format() })
      res.status(200).send()
    } catch (err) {
      warn('stripeWebhook: error processing event.', { eventId: event.id, type: event.type, err })
      res.status(500).send('Internal Server Error')
    }
  }
}

export default StripeWebhook
