import {pagePlugin} from '../live-kit/page.mjs'
export {inject} from '../live-kit/index.mjs'
export const name='dsh-aif'
export const {bind,apply}=pagePlugin('aif')
export {bindItems} from './items.mjs'
