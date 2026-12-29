import Razorpay from 'razorpay'

/** One gateway client for everything about document orders, so a test can stand
 *  in for the gateway in one place. */
export const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID!,
  key_secret: process.env.RAZORPAY_KEY_SECRET!,
})
