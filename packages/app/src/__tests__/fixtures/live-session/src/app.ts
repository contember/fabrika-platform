import { serve } from '@fabrika/app/implement'
import { contract } from '../fabrika.contract'

export const mailer = () => serve(contract, { database: null })
