import React from 'react'
import { Popup } from './Popup.jsx'

// Android: shown before every question from Android about location. Google Play asks
// for the first sentence: the word location, every use in the background and "even
// when the app is closed or not in use".
export function LocationCard ({ always = false, onContinue, onNotNow }) {
  return (
    <Popup
      title='Location access'
      text={<>
        PearCircle collects location data to show your circles where you are, tell them when you arrive at or leave a place and record your trips, even when the app is closed or not in use.
        <br /><br />
        Only the people in your circles can see it. It is never used for ads.
        {always && <><br /><br />On the next screen, choose Allow all the time.</>}
      </>}
      confirmLabel='Continue'
      onConfirm={onContinue}
      closeLabel='Not now'
      onClose={onNotNow}
    />
  )
}
