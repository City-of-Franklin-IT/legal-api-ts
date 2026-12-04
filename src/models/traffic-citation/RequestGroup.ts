'use strict';

// Types
import { Sequelize, Model, ModelStatic, DataTypes } from "sequelize"
import * as Types from './types'

export default (sequelize: Sequelize, dataTypes: typeof DataTypes) => {

  class RequestGroup extends Model<Types.RequestGroupInterface> {
    declare id: number
    declare groupNumber: string
    declare primaryId: string | null
    declare dueDate: string | null
    declare uuid: string
    declare createdAt: Date
    declare createdBy: string | null
    declare updatedAt: Date
    declare updatedBy: string | null

    static associate({ Requester, Notification }: { Requester: ModelStatic<Model<Types.RequesterInterface>>, Notification: ModelStatic<Model<Types.NotificationInterface>> }) {
      this.hasMany(Requester, { sourceKey: 'uuid', foreignKey: 'groupId' })
      this.hasMany(Notification, { sourceKey: 'uuid', foreignKey: 'groupId' })
    }
  }

  RequestGroup.init({
    id: {
      type: dataTypes.BIGINT,
      allowNull: false,
      primaryKey: true,
      autoIncrement: true
    },
    groupNumber: {
      type: dataTypes.STRING(9),
      allowNull: false
    },
    primaryId: {
      type: dataTypes.UUID
    },
    dueDate: {
      type: dataTypes.DATEONLY
    },
    uuid: {
      type: dataTypes.UUID,
      allowNull: false,
      defaultValue: dataTypes.UUIDV4
    },
    createdAt: {
      type: dataTypes.DATE,
      allowNull: false
    },
    createdBy: {
      type: dataTypes.STRING(255)
    },
    updatedAt: {
      type: dataTypes.DATE,
      allowNull: false
    },
    updatedBy: {
      type: dataTypes.STRING(255)
    }
  },{
    sequelize,
    freezeTableName: true,
    modelName: 'RequestGroup',
    tableName: 'request_group'
  })

  return RequestGroup
}
