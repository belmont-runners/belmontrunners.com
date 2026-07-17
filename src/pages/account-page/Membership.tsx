import React, { useState } from 'react'
import * as PropTypes from 'prop-types'
import { connect } from 'react-redux'
import { Button, Card, CardContent, Typography } from '@mui/material'
import { IRedisState, IUser } from '../../entities/User'
import calc from '../../utilities/membershipUtils'
import { compose } from 'underscore'
import dayjs from 'dayjs'
import localizedFormat from 'dayjs/plugin/localizedFormat'
dayjs.extend(localizedFormat)
import { Link } from 'react-router-dom'
import { JOIN } from '../../urls'
import { functions } from '../../firebase'
import { httpsCallable } from 'firebase/functions'

interface Props {
  userData: any
}

function Membership({ userData }: Props) {
  const userDataJS: IUser = userData.toJS()
  const membershipStatus = calc(userDataJS)
  const hasActiveAutoRenewal = userDataJS.stripeSubscriptionStatus === 'active'

  const [isOpeningPortal, setIsOpeningPortal] = useState(false)
  const [portalErrorMessage, setPortalErrorMessage] = useState<string>()

  const handleManageSubscription = async () => {
    setIsOpeningPortal(true)
    setPortalErrorMessage(undefined)
    try {
      const createBillingPortalSessionFn = httpsCallable(functions, 'createBillingPortalSession')
      const response = await createBillingPortalSessionFn({
        origin: window.origin,
        returnUrl: window.location.href
      })
      const data = response.data as { url: string }
      window.location.href = data.url
    } catch (error) {
      console.warn('Error creating billing portal session:', error)
      setPortalErrorMessage('Failed to open subscription management. Please try again.')
      setIsOpeningPortal(false)
    }
  }

  const getMembershipStatusMessage = () => {
    if (membershipStatus.isAMember) {
      if (hasActiveAutoRenewal) { // isAMember && auto-renewing, regardless of expiry-soon
        return (
            <>
              Your membership auto-renews on <span
                className="text-success">{dayjs(userDataJS.membershipExpiresAt).format('LL')}</span>.
            </>
        )
      } else if (membershipStatus.isMembershipExpiresSoon) { // isAMember && isMembershipExpiresSoon
        return (
            <>
              Your membership expires on <span
                className="text-danger">{dayjs(userDataJS.membershipExpiresAt).format('LL')}</span>.<br/>
              Click <Link
                to={{pathname: JOIN}}>here</Link> to renew your membership.
            </>
        )
      } else { // isAMember && !isMembershipExpiresSoon
        return (
            <>
              Your membership expires on <span
                className="text-success">{dayjs(userDataJS.membershipExpiresAt).format('LL')}.</span>
            </>
        )
      }
    } else if (membershipStatus.isMembershipExpired) {
      return (
          <>
            Your membership expired on <span
              className="text-danger">{dayjs(userDataJS.membershipExpiresAt).format('LL')}</span>.<br/>
            Click <Link
              to={{pathname: JOIN}}>here</Link> to renew your membership.
          </>
      )
    } else { // was never a member
      return (
          <>
            You are not a member. Click <Link
              to={{pathname: JOIN}}>here</Link> to join.
          </>
      )
    }
  }
  return (
      <Card className="d-flex flex-row align-content-center my-4">
        <div className="mr-auto">
          <CardContent>
            <Typography component="h6" variant="h6">
              Membership
            </Typography>
            <Typography color="textSecondary">
              {
                getMembershipStatusMessage()
              }
            </Typography>
            {userDataJS.stripeSubscriptionId && (
              <div className="mt-2">
                <Button
                  variant="outlined"
                  size="small"
                  disabled={isOpeningPortal}
                  onClick={handleManageSubscription}
                >
                  {isOpeningPortal ? 'Loading...' : 'Manage subscription'}
                </Button>
                {portalErrorMessage && (
                  <Typography color="error" variant="body2" className="mt-1">
                    {portalErrorMessage}
                  </Typography>
                )}
              </div>
            )}
          </CardContent>
        </div>
      </Card>
  )
}

Membership.propTypes = {
  userData: PropTypes.object.isRequired
}

const mapStateToProps = ({ currentUser: { userData } }: IRedisState) => {
  return {
    userData: userData ||
        // @ts-ignore
        new IMap()
  }
}

export default compose(
    connect(mapStateToProps)
)(Membership)
